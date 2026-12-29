import type { IncidentEngine } from "./incident-engine.ts";

/**
 * Runs the step that decides about monitoring alerts every 2 minutes, and once at the start: a wait for a page
 * also ends when no sync comes, and a longer pause between two steps shows that the computer slept.
 */

export const DECIDE_INTERVAL_MS = 2 * 60_000;

type SetTimer = (fn: () => void, ms: number) => () => void;

const interval: SetTimer = (fn, ms) => {
  const timer = setInterval(fn, ms);
  return () => clearInterval(timer);
};

/** Answers the stop. `decide` never rejects. */
export function startAlertDecisions(
  engine: Pick<IncidentEngine, "decide">,
  setTimer: SetTimer = interval,
  everyMs: number = DECIDE_INTERVAL_MS,
): () => void {
  const step = (): void => {
    void engine.decide();
  };
  step();
  return setTimer(step, everyMs);
}
