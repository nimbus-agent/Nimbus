import { Box, Text } from "ink";
import React from "react";

import {
  CANCEL_HINT_DURATION_MS,
  DOUBLE_CTRL_C_WINDOW_MS,
  MIN_HEIGHT_THRESHOLD,
  STOP_CONFIRM_WAIT_MS,
} from "./constants.ts";
import { useIpc } from "./ipc-context.ts";
import { Panes } from "./Panes.tsx";
import { QueryInput } from "./QueryInput.tsx";
import type { ResultStreamEntry } from "./ResultStream.tsx";
import { initialTuiState, tuiReducer } from "./state.ts";
import { formatHitlBanner, useConsent } from "./use-consent.ts";
import { useGatewayEvents } from "./use-gateway-events.ts";
import { useReconnect } from "./use-reconnect.ts";
import { useTerminalSize } from "./use-terminal-size.ts";

interface Props {
  readonly historyPath: string;
  readonly onExit: () => void;
}

export function App({ historyPath, onExit }: Props): React.JSX.Element {
  const { client, logger } = useIpc();
  const [state, dispatch] = React.useReducer(tuiReducer, initialTuiState);
  const [entries, setEntries] = React.useState<ResultStreamEntry[]>([]);
  const [clearKey, setClearKey] = React.useState(0);
  const [showCancelHint, setShowCancelHint] = React.useState(false);
  const lastCtrlCRef = React.useRef<number>(0);
  /** Stops and answers the gateway has not confirmed yet; an exit waits a moment for them. */
  const unconfirmedRef = React.useRef(new Set<Promise<void>>());
  const exitingRef = React.useRef(false);
  const exitTimerRef = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hintTimerRef = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const unmountedRef = React.useRef(false);
  /** Two keys in one stdin chunk reach the same render's handler: a stream is stopped once. */
  const stoppedRef = React.useRef(new Set<string>());
  /** Goes up at each stop, so a question whose answer had not started by then is stopped as well. */
  const stopsRef = React.useRef(0);
  const leaveRef = React.useRef<() => void>(onExit);

  useGatewayEvents(client, dispatch);
  const addEntry = React.useCallback((entry: ResultStreamEntry): void => {
    setEntries((e) => [...e, entry]);
  }, []);
  const answerConsent = useConsent({ client, logger, dispatch, addEntry });

  React.useEffect(() => {
    if (process.env["NIMBUS_BENCH"] === "1") {
      process.stderr.write("[tui] first-frame\n");
    }
  }, []);

  const prevModeRef = React.useRef(state.mode);
  React.useEffect(() => {
    const prev = prevModeRef.current;
    prevModeRef.current = state.mode;
    // From `awaiting-hitl` too: a run can end with its prompt still open (the request timed out).
    if ((prev === "streaming" || prev === "awaiting-hitl") && state.mode === "idle") {
      if (state.liveBuffer !== "") {
        const text = state.liveBuffer;
        const isError = state.lastError !== null;
        setEntries((e) => [...e, isError ? { kind: "error", text } : { kind: "reply", text }]);
      } else if (state.lastError !== null) {
        setEntries((e) => [...e, { kind: "error", text: state.lastError as string }]);
      }
      dispatch({ type: "flush-live" });
    }
  }, [state.mode, state.liveBuffer, state.lastError]);

  const { cols, rows } = useTerminalSize();

  React.useEffect(() => {
    if (rows === 0) {
      return;
    }
    if (rows < MIN_HEIGHT_THRESHOLD) {
      logger.info({ event: "tui.short-terminal-exit", rows }, "exiting for short terminal");
      leaveRef.current();
    }
  }, [rows, logger]);

  React.useEffect(
    () => () => {
      unmountedRef.current = true;
      clearTimeout(exitTimerRef.current);
      clearTimeout(hintTimerRef.current);
    },
    [],
  );

  useReconnect(client, state.mode, dispatch);

  const sessionIdRef = React.useRef<string>(crypto.randomUUID());

  const handleSubmit = async (query: string): Promise<void> => {
    // A press before this question does not make the next one, which stops it, an exit.
    lastCtrlCRef.current = 0;
    clearTimeout(hintTimerRef.current);
    setShowCancelHint(false);
    const stops = stopsRef.current;
    setEntries((e) => [...e, { kind: "query", text: query }]);
    setClearKey((k) => k + 1);
    try {
      const res = await client.call<{ streamId: string }>("engine.askStream", {
        input: query,
        sessionId: sessionIdRef.current,
      });
      if (stops !== stopsRef.current) {
        addEntry({ kind: "error", text: "(canceled by user)" });
        await stopModel(res.streamId);
        return;
      }
      dispatch({ type: "submit", streamId: res.streamId, query });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      logger.debug({ event: "tui.submit.error", err: msg }, "submit failed");
      dispatch({ type: "disconnect" });
    }
  };

  const track = (told: Promise<void>): void => {
    unconfirmedRef.current.add(told);
    void told.finally(() => unconfirmedRef.current.delete(told));
  };

  const declineOpen = (): void => {
    for (const request of state.hitlQueue) {
      track(answerConsent(request, false));
    }
  };

  /** Exits once the gateway has what it was just told, or after a short wait; later calls do nothing. */
  const exitOnceConfirmed = (): void => {
    if (exitingRef.current) {
      return;
    }
    exitingRef.current = true;
    if (unconfirmedRef.current.size === 0) {
      onExit();
      return;
    }
    const giveUp = Promise.withResolvers<void>();
    exitTimerRef.current = setTimeout(giveUp.resolve, STOP_CONFIRM_WAIT_MS);
    void Promise.race([Promise.allSettled(unconfirmedRef.current), giveUp.promise]).then(() => {
      clearTimeout(exitTimerRef.current);
      // Unmounted meanwhile: a signal is already ending the app.
      if (!unmountedRef.current) {
        onExit();
      }
    });
  };

  const handleHitlKey = (key: string): void => {
    const current = state.hitlQueue[0];
    if (current === undefined) {
      return;
    }
    if (key === "a" || key === "r") {
      track(answerConsent(current, key === "a"));
    } else if (key === "q") {
      leave();
    }
    // 'd' is a no-op: the banner already shows the whole prompt.
  };

  /** No further text is shown; the gateway stops the model that writes it. */
  const stopModel = async (streamId: string): Promise<void> => {
    if (stoppedRef.current.has(streamId)) {
      return;
    }
    stoppedRef.current.add(streamId);
    try {
      await client.call("engine.cancelStream", { streamId });
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      logger.warn({ event: "tui.cancel.error", streamId, err }, "the gateway was not told to stop");
      addEntry({
        kind: "error",
        text: "The model could not be stopped; it may go on in the background.",
      });
    }
  };

  /** Tells the gateway to stop the answer under way, or about to start, and declines open approvals. */
  const stopAll = (): void => {
    stopsRef.current += 1;
    if (state.activeStreamId !== null) {
      track(stopModel(state.activeStreamId));
    }
    declineOpen();
  };

  /** The one way out: the gateway is told to stop before the app closes. */
  const leave = (): void => {
    stopAll();
    exitOnceConfirmed();
  };
  leaveRef.current = leave;

  const handleCancelKey = (): void => {
    const now = Date.now();
    // With the gateway gone there is nothing to stop, and the banner says that Ctrl+C exits.
    if (state.mode === "disconnected" || now - lastCtrlCRef.current < DOUBLE_CTRL_C_WINDOW_MS) {
      logger.debug({ event: "tui.cancel.exit" }, "Ctrl+C — exiting");
      leave();
      return;
    }
    lastCtrlCRef.current = now;
    // Open approvals are declined, not left to be approved afterwards. One can be on screen with no
    // answer under way: it came before the answer's id, or just after the stop.
    stopAll();
    if (state.activeStreamId !== null) {
      // The text so far goes above the line that says it was stopped.
      if (state.liveBuffer !== "") {
        addEntry({ kind: "reply", text: state.liveBuffer });
        dispatch({ type: "flush-live" });
      }
      dispatch({ type: "cancel" });
      addEntry({ kind: "error", text: "(canceled by user)" });
    }
    setShowCancelHint(true);
    clearTimeout(hintTimerRef.current);
    hintTimerRef.current = setTimeout(() => {
      setShowCancelHint(false);
    }, CANCEL_HINT_DURATION_MS);
  };

  const hitlBanner = formatHitlBanner(state.hitlQueue);

  const disconnected = state.mode === "disconnected";

  return (
    <Box flexDirection="column">
      {disconnected ? (
        <Text color="yellow">⚠ Gateway disconnected — reconnecting… (press Ctrl+C to exit)</Text>
      ) : null}
      <QueryInput
        mode={state.mode}
        historyPath={historyPath}
        onSubmit={(q) => {
          track(handleSubmit(q));
        }}
        onHitlKey={handleHitlKey}
        onCancelKey={handleCancelKey}
        showCancelHint={showCancelHint}
      />
      <Panes
        cols={cols}
        mode={state.mode}
        entries={entries}
        liveBuffer={state.liveBuffer}
        hitlBanner={hitlBanner}
        clearKey={clearKey}
      />
      <Text dimColor>{disconnected ? "Ctrl+C to exit" : "Ctrl+C twice to exit"}</Text>
    </Box>
  );
}
