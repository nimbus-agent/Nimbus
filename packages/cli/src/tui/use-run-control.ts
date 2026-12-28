/** Asking, stopping and leaving: every way out of a run or of the app goes through here. */
import React from "react";

import type { Clock } from "./clock.ts";
import {
  CANCEL_HINT_DURATION_MS,
  CTRL_C_IGNORE_MS,
  CTRL_C_QUIET_MS,
  DOUBLE_CTRL_C_WINDOW_MS,
  STOP_CONFIRM_WAIT_MS,
} from "./constants.ts";
import type { useIpc } from "./ipc-context.ts";
import { type HitlRequest, runUnderWay, type TuiState } from "./state.ts";
import type { TuiStore } from "./tui-store.ts";
import type { AnswerConsent } from "./use-consent.ts";

/** What was on screen when a key was pressed. */
export interface ScreenShot {
  readonly front: string | undefined;
  readonly runId: number | undefined;
}

export function screenShot(state: TuiState): ScreenShot {
  return {
    front: state.hitlQueue[0]?.requestId,
    runId: runUnderWay(state) ? state.runId : undefined,
  };
}

/** The last thing Ctrl+C or Esc did, for the status line. */
export type StopHint = "none" | "again" | "stopped";

export interface RunControl {
  readonly hint: StopHint;
  /** Sends a question; `false` when the app is on its way out. */
  readonly submit: (query: string) => boolean;
  readonly ctrlC: () => void;
  readonly escape: (shot: ScreenShot) => void;
  /** Any key but Ctrl+C ends the time in which Ctrl+C is ignored. */
  readonly otherKey: () => void;
  readonly answer: (request: HitlRequest, approved: boolean) => void;
  readonly leave: () => void;
}

interface Deps {
  readonly store: TuiStore;
  readonly client: ReturnType<typeof useIpc>["client"];
  readonly logger: ReturnType<typeof useIpc>["logger"];
  readonly clock: Clock;
  readonly onExit: () => void;
  readonly answerConsent: AnswerConsent;
}

const NEVER = Number.NEGATIVE_INFINITY;

export function useRunControl(deps: Deps): RunControl {
  const { store, client, logger, clock, onExit, answerConsent } = deps;
  const [hint, setHint] = React.useState<StopHint>("none");
  const lastCtrlCRef = React.useRef(NEVER);
  const ignoreUntilRef = React.useRef(NEVER);
  /** Stops and answers the gateway has not confirmed yet; an exit waits a moment for them. */
  const unconfirmedRef = React.useRef(new Set<Promise<void>>());
  const exitingRef = React.useRef(false);
  const exitTimerRef = React.useRef<(() => void) | undefined>(undefined);
  const hintTimerRef = React.useRef<(() => void) | undefined>(undefined);
  const unmountedRef = React.useRef(false);
  /** A stream is stopped once, however many ways reach it. */
  const stoppedRef = React.useRef(new Set<string>());
  const sessionIdRef = React.useRef<string>(crypto.randomUUID());

  React.useEffect(
    () => () => {
      unmountedRef.current = true;
      exitTimerRef.current?.();
      hintTimerRef.current?.();
    },
    [],
  );

  const showHint = (next: StopHint): void => {
    hintTimerRef.current?.();
    setHint(next);
    if (next !== "none") {
      hintTimerRef.current = clock.after(CANCEL_HINT_DURATION_MS, () => {
        setHint("none");
      });
    }
  };

  const track = (told: Promise<void>): void => {
    unconfirmedRef.current.add(told);
    void told.finally(() => unconfirmedRef.current.delete(told));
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
      store.dispatch({
        type: "note",
        text: "The model could not be stopped; it may go on in the background.",
      });
    }
  };

  /** Stops the answer under way, or about to start, and declines open approvals. */
  const stopAll = (): void => {
    const { activeStreamId, hitlQueue } = store.getState();
    store.dispatch({ type: "cancel" });
    if (activeStreamId !== null) {
      track(stopModel(activeStreamId));
    }
    for (const request of hitlQueue) {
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
    exitTimerRef.current = clock.after(STOP_CONFIRM_WAIT_MS, giveUp.resolve);
    void Promise.race([Promise.allSettled(unconfirmedRef.current), giveUp.promise]).then(() => {
      exitTimerRef.current?.();
      // Unmounted meanwhile: a signal is already ending the app.
      if (!unmountedRef.current) {
        onExit();
      }
    });
  };

  const leave = (): void => {
    stopAll();
    exitOnceConfirmed();
  };

  const stop = (): void => {
    stopAll();
    lastCtrlCRef.current = NEVER;
    showHint("stopped");
  };

  const ask = async (runId: number, query: string): Promise<void> => {
    try {
      const res = await client.call<{ streamId: string }>("engine.askStream", {
        input: query,
        sessionId: sessionIdRef.current,
      });
      if (store.getState().runId !== runId) {
        await stopModel(res.streamId);
        return;
      }
      store.dispatch({ type: "stream-started", runId, streamId: res.streamId, at: clock.now() });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      logger.debug({ event: "tui.submit.error", err: msg }, "submit failed");
      // A question that was stopped since says nothing about the connection now.
      if (store.getState().runId === runId) {
        store.dispatch({ type: "disconnect" });
      }
    }
  };

  const submit = (query: string): boolean => {
    if (exitingRef.current) {
      return false;
    }
    // A press or a stop before this question does not count against the next Ctrl+C.
    lastCtrlCRef.current = NEVER;
    ignoreUntilRef.current = NEVER;
    showHint("none");
    store.dispatch({ type: "submit", query, at: clock.now() });
    track(ask(store.getState().runId, query));
    return true;
  };

  const ctrlC = (): void => {
    const now = clock.now();
    const state = store.getState();
    // With the gateway gone there is nothing to stop, and the banner says that Ctrl+C exits.
    if (state.mode === "disconnected") {
      leave();
      return;
    }
    // A press that stops or declines never counts toward the exit.
    if (runUnderWay(state) || state.hitlQueue.length > 0) {
      stop();
      ignoreUntilRef.current = now + CTRL_C_IGNORE_MS;
      return;
    }
    if (now < ignoreUntilRef.current) {
      ignoreUntilRef.current = Math.max(ignoreUntilRef.current, now + CTRL_C_QUIET_MS);
      return;
    }
    if (now - lastCtrlCRef.current < DOUBLE_CTRL_C_WINDOW_MS) {
      logger.debug({ event: "tui.cancel.exit" }, "Ctrl+C — exiting");
      leave();
      return;
    }
    lastCtrlCRef.current = now;
    showHint("again");
  };

  const answer = (request: HitlRequest, approved: boolean): void => {
    track(answerConsent(request, approved));
  };

  /** Rejects the request, or else stops the run, that was on screen when Esc was pressed. */
  const onEscape = (shot: ScreenShot): void => {
    const state = store.getState();
    const front = state.hitlQueue[0];
    if (shot.front !== undefined) {
      // Another request may have come to the front since: it is not the one Esc was pressed for.
      if (front?.requestId === shot.front) {
        answer(front, false);
      }
      return;
    }
    if (shot.runId === state.runId && runUnderWay(state)) {
      stop();
    }
  };

  const otherKey = (): void => {
    ignoreUntilRef.current = NEVER;
  };

  return { hint, submit, ctrlC, escape: onEscape, otherKey, answer, leave };
}
