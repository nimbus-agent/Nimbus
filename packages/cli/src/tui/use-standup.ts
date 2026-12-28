/** `/standup`: asks `agents.standup` over the open connection and waits for its notification. */
import React from "react";

import type { Clock } from "./clock.ts";
import type { useIpc } from "./ipc-context.ts";
import type { TuiStore } from "./tui-store.ts";

const DAY_MS = 86_400_000;
const PER_SECTION = 10;

interface Outcome {
  readonly sessionId: unknown;
  readonly text?: string;
  readonly error?: string;
}

interface Waiting {
  readonly runId: number;
  /** Set by the request's own reply; a brief can arrive before it. */
  sessionId: string | undefined;
  readonly early: Outcome[];
}

interface Deps {
  readonly store: TuiStore;
  readonly client: ReturnType<typeof useIpc>["client"];
  readonly clock: Clock;
}

function fields(params: unknown): Record<string, unknown> {
  return typeof params === "object" && params !== null ? (params as Record<string, unknown>) : {};
}

function briefOutcome(params: unknown): Outcome {
  const { sessionId, brief } = fields(params);
  return typeof brief === "string"
    ? { sessionId, text: brief }
    : { sessionId, error: "Malformed standup.briefReady payload" };
}

function errorOutcome(params: unknown): Outcome {
  const { sessionId, error } = fields(params);
  return { sessionId, error: typeof error === "string" ? error : "The standup failed" };
}

/** Starts the standup of one run; its end is dispatched with that run's number. */
export function useStandup({ store, client, clock }: Deps): (runId: number) => Promise<void> {
  const waitingRef = React.useRef<Waiting | null>(null);

  const finish = React.useCallback(
    (runId: number, outcome: Omit<Outcome, "sessionId">): void => {
      if (waitingRef.current?.runId === runId) {
        waitingRef.current = null;
      }
      store.dispatch({ type: "standup-done", runId, at: clock.now(), ...outcome });
    },
    [store, clock],
  );

  React.useEffect(() => {
    const take = (outcome: Outcome): void => {
      const waiting = waitingRef.current;
      if (waiting === null) {
        return;
      }
      if (waiting.sessionId === undefined) {
        waiting.early.push(outcome);
      } else if (outcome.sessionId === waiting.sessionId) {
        finish(waiting.runId, outcome);
      }
    };
    const ready = (p: unknown): void => take(briefOutcome(p));
    const failed = (p: unknown): void => take(errorOutcome(p));
    client.onNotification("standup.briefReady", ready);
    client.onNotification("standup.briefError", failed);
    return () => {
      client.offNotification("standup.briefReady", ready);
      client.offNotification("standup.briefError", failed);
    };
  }, [client, finish]);

  return async (runId) => {
    const waiting: Waiting = { runId, sessionId: undefined, early: [] };
    waitingRef.current = waiting;
    try {
      const res = await client.call<unknown>("agents.standup", {
        sinceMs: DAY_MS,
        perSection: PER_SECTION,
      });
      const { sessionId } = fields(res);
      if (typeof sessionId !== "string") {
        finish(runId, { error: "Malformed agents.standup reply" });
        return;
      }
      waiting.sessionId = sessionId;
      const arrived = waiting.early.find((o) => o.sessionId === sessionId);
      // A newer standup has its own wait: this one's brief is no longer wanted.
      if (arrived !== undefined && waitingRef.current === waiting) {
        finish(runId, arrived);
      }
    } catch (e) {
      finish(runId, { error: e instanceof Error ? e.message : String(e) });
    }
  };
}
