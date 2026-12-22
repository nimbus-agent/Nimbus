/**
 * The deps-watch trigger (Phase 12 slice 8, ruling W8): a debounced, single-flight pass over `util/pass-scheduler.ts`
 * (a burst of syncs coalesces into one pass, a sync during a pass gets exactly one follow-up, `stop()` aborts the pass
 * at its next batch), triggered after a successful sync of `github` only and never on a demo gateway (I41). It never
 * throws: a failed pass goes to `onError`.
 */
import { createPassScheduler } from "../../util/pass-scheduler.ts";
import type { DepsWatchPassCounts } from "./deps-watch.ts";

/** The trigger's service: open bot PRs are GitHub `pr` items. */
export const DEPS_WATCH_TRIGGER_SERVICE = "github";
/** Coalesce a burst of syncs. */
export const DEPS_WATCH_DEBOUNCE_MS = 30_000;

export interface DepsWatchRefresherDeps {
  /** A demo gateway builds the refresher but never runs a pass. */
  readonly demo: boolean;
  readonly debounceMs?: number;
  /** One pass; the scheduler's signal is aborted by `stop()`. */
  readonly runPass: (signal: AbortSignal) => Promise<DepsWatchPassCounts>;
  readonly onError?: (err: unknown) => void;
}

export interface DepsWatchRefresher {
  /** Called after each successful connector sync; arms the pass only for `github`, never on a demo gateway. */
  readonly onSync: (serviceId: string) => void;
  readonly stop: () => void;
}

export function createDepsWatchRefresher(deps: DepsWatchRefresherDeps): DepsWatchRefresher {
  const scheduler = createPassScheduler<DepsWatchPassCounts, undefined>({
    debounceMs: deps.debounceMs ?? DEPS_WATCH_DEBOUNCE_MS,
    runPass: (signal) => deps.runPass(signal),
    scheduledOptions: undefined,
    onError: (err) => deps.onError?.(err),
    // `runNow` is not exposed, so a refusal is never built.
    refuse: (kind) => new Error(`deps-watch pass refused: ${kind}`),
  });
  return {
    onSync: (serviceId) => {
      if (deps.demo || serviceId !== DEPS_WATCH_TRIGGER_SERVICE) return;
      scheduler.trigger();
    },
    stop: scheduler.stop,
  };
}
