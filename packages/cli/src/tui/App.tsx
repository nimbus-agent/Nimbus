import { Box, Text } from "ink";
import React from "react";

import {
  CANCEL_HINT_DURATION_MS,
  DOUBLE_CTRL_C_WINDOW_MS,
  MIN_HEIGHT_THRESHOLD,
} from "./constants.ts";
import { useIpc } from "./ipc-context.ts";
import { Panes } from "./Panes.tsx";
import { QueryInput } from "./QueryInput.tsx";
import type { ResultStreamEntry } from "./ResultStream.tsx";
import { initialTuiState, tuiReducer } from "./state.ts";
import { useGatewayEvents } from "./use-gateway-events.ts";
import { useReconnect } from "./use-reconnect.ts";
import { useTerminalSize } from "./use-terminal-size.ts";

interface Props {
  readonly historyPath: string;
  readonly onExit: () => void;
}

function formatHitlOutcome(approved: number, rejected: number): string {
  if (rejected === 0) {
    return "✓ approved all";
  }
  if (approved === 0) {
    return "✗ rejected all";
  }
  return `✓ approved ${String(approved)}, ✗ rejected ${String(rejected)}`;
}

function formatHitlBanner(batch: NonNullable<ReturnType<typeof tuiReducer>["hitlBatch"]>): string {
  const req = batch.requests[batch.cursor];
  if (req === undefined) {
    return "";
  }
  const body = JSON.stringify(req.params, null, 2);
  const indented = body
    .split("\n")
    .map((l) => `  ${l}`)
    .join("\n");
  return (
    "──[ consent required ]──\n" +
    `Action: ${req.action}\n` +
    `${indented}\n` +
    `(${String(batch.cursor + 1)} of ${String(batch.requests.length)} pending)`
  );
}

export function App({ historyPath, onExit }: Props): React.JSX.Element {
  const { client, logger } = useIpc();
  const [state, dispatch] = React.useReducer(tuiReducer, initialTuiState);
  const [entries, setEntries] = React.useState<ResultStreamEntry[]>([]);
  const [clearKey, setClearKey] = React.useState(0);
  const [showCancelHint, setShowCancelHint] = React.useState(false);
  const lastCtrlCRef = React.useRef<number>(0);

  useGatewayEvents(client, dispatch);

  React.useEffect(() => {
    if (process.env["NIMBUS_BENCH"] === "1") {
      process.stderr.write("[tui] first-frame\n");
    }
  }, []);

  const prevModeRef = React.useRef(state.mode);
  React.useEffect(() => {
    const prev = prevModeRef.current;
    prevModeRef.current = state.mode;
    if (prev === "streaming" && state.mode === "idle") {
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
      onExit();
    }
  }, [rows, logger, onExit]);

  useReconnect(client, state.mode, dispatch);

  const sessionIdRef = React.useRef<string>(crypto.randomUUID());

  const handleSubmit = async (query: string): Promise<void> => {
    setEntries((e) => [...e, { kind: "query", text: query }]);
    setClearKey((k) => k + 1);
    try {
      const res = await client.call<{ streamId: string }>("engine.askStream", {
        input: query,
        sessionId: sessionIdRef.current,
      });
      dispatch({ type: "submit", streamId: res.streamId, query });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      logger.debug({ event: "tui.submit.error", err: msg }, "submit failed");
      dispatch({ type: "disconnect" });
    }
  };

  const handleHitlKey = (key: string): void => {
    if (state.hitlBatch === null) {
      return;
    }
    if (key === "a" || key === "r") {
      dispatch({ type: "hitl-advance", approved: key === "a" });
    } else if (key === "d") {
      // formatHitlBanner already renders the full payload JSON-pretty
      // without truncation, so 'd' is effectively a no-op in v0.1.0.
    } else if (key === "q") {
      void client
        .call("consent.respond", {
          batchId: state.hitlBatch.batchId,
          decisions: state.hitlBatch.requests.map((r) => ({
            actionId: r.actionId,
            approved: false,
          })),
        })
        .catch(() => undefined);
      onExit();
    }
  };

  React.useEffect(() => {
    if (state.hitlBatch === null) {
      return;
    }
    const { batchId, requests, cursor, decisions } = state.hitlBatch;
    if (cursor >= requests.length) {
      const approved = decisions.filter((d) => d.approved).length;
      const rejected = decisions.length - approved;
      const outcome = formatHitlOutcome(approved, rejected);
      setEntries((e) => [...e, { kind: "hitl-outcome", text: outcome }]);
      void client.call("consent.respond", { batchId, decisions }).catch((err) => {
        logger.debug({ event: "tui.consent.error", err: String(err) }, "consent failed");
      });
      dispatch({ type: "hitl-resolve" });
    }
  }, [state.hitlBatch, client, logger]);

  const handleCancelKey = (): void => {
    const now = Date.now();
    if (now - lastCtrlCRef.current < DOUBLE_CTRL_C_WINDOW_MS) {
      logger.debug({ event: "tui.cancel.exit" }, "double Ctrl+C — exiting");
      onExit();
      return;
    }
    lastCtrlCRef.current = now;
    if (state.mode === "streaming") {
      logger.debug(
        { event: "tui.cancel.local", streamId: state.activeStreamId },
        "local-only cancel (engine.cancelStream not implemented — LLM may continue)",
      );
      dispatch({ type: "cancel" });
      setEntries((e) => [
        ...e,
        {
          kind: "error",
          text: "(canceled by user — LLM may continue in the background)",
        },
      ]);
    }
    setShowCancelHint(true);
    setTimeout(() => {
      setShowCancelHint(false);
    }, CANCEL_HINT_DURATION_MS);
  };

  const hitlBanner = state.hitlBatch === null ? null : formatHitlBanner(state.hitlBatch);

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
          void handleSubmit(q);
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
      <Text dimColor>Ctrl+C twice to exit</Text>
    </Box>
  );
}
