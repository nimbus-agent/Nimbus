import { expect } from "bun:test";

/**
 * Shared measurement for the "costs linear, not quadratic, time" tests.
 *
 * Each test times a call at four input sizes (three doublings) and compares what one unit of input
 * costs at the largest size with what it costs at the smallest: the same when the work is linear,
 * 8x as much when it is quadratic.
 *
 * Interference — a GC pause, or another `bun test --parallel` worker on a runner with no spare
 * core — only ever ADDS time, so the best of several batches is kept for each size. That alone is
 * not enough. A busy runner takes the core away in slices: a long batch loses it every time, a
 * short one often not at all, and a linear scan has measured 4.6x that way (macOS, 2026-12-28). So:
 *
 * - every batch works through the same amount of input (a smaller size is called more often), and
 *   linear batches lose the core alike;
 * - the sizes take turns, so a slow second hits all of them and not only the one being timed;
 * - a curve that is not under the bound yet is timed for more rounds. A quadratic one is over it in
 *   every round.
 */

/** One round can be all noise. */
const MIN_ROUNDS = 3;
const MAX_ROUNDS = 10;

/** Then a curve is reported with its numbers, instead of being cut off by the test's own limit. */
const MEASURING_LIMIT_MS = 10_000;

/** The limit of a test that measures growth: the asserted bounds decide, not Bun's default of 5 s. */
export const GROWTH_TEST_TIMEOUT_MS = 30_000;

/**
 * Largest allowed ratio between the best batch of the largest size and that of the smallest.
 *
 * Linear growth is 1x, about 2x when the larger input no longer fits a cache that other processes
 * use too, and quadratic growth is 8x.
 */
export const LINEAR_GROWTH_MAX_RATIO = 4;

/**
 * Floor for the smallest size's sample, so a fast machine measuring near the clock's resolution
 * cannot manufacture a huge ratio out of noise.
 */
const BASELINE_FLOOR_MS = 0.5;

/** How often a batch looks at the clock, to end once it is over the ceiling. */
const CALLS_PER_CLOCK_READ = 16;

export interface GrowthCase {
  /** Input sizes, smallest first, each twice the one before. Four sizes = three doublings. */
  readonly sizes: readonly number[];
  /**
   * Calls per batch at the LARGEST size, so a linear batch lasts milliseconds rather than clock
   * noise. A smaller size gets as many more as it is smaller.
   */
  readonly repeats: number;
  /**
   * Upper bound on the best batch at any size. A steep regression is over it at a small size
   * already, so it fails fast instead of hanging the suite.
   */
  readonly perSizeCeilingMs: number;
  /**
   * Builds the input for size `n` and returns the call to time. It runs once untimed to warm the
   * JIT, which is also where a caller can assert the call's result.
   */
  readonly makeCall: (n: number) => () => void;
  /** The clock in ms; only this helper's own tests replace it. */
  readonly now?: () => number;
}

/** Each run of the returned function times one batch of size `n` and gives the best time so far. */
function batchTimer(c: GrowthCase, n: number, now: () => number): () => number {
  const calls = Math.round((c.repeats * (c.sizes.at(-1) ?? n)) / n);
  let call: (() => void) | undefined;
  let best = Number.POSITIVE_INFINITY;
  const timeBatch = (run: () => void): number => {
    const startedAt = now();
    for (let i = 1; i <= calls; i += 1) {
      run();
      // A regression can make a batch of cheap calls last for minutes, so it is cut short.
      if (i % CALLS_PER_CLOCK_READ === 0 && now() - startedAt >= c.perSizeCeilingMs) break;
    }
    return now() - startedAt;
  };
  return () => {
    if (call === undefined) {
      // Not before its first turn: a smaller size over the ceiling ends the test before this one runs.
      call = c.makeCall(n);
      call();
    }
    best = Math.min(best, timeBatch(call));
    // One batch over the ceiling may have lost the core and is timed again. Two are a regression.
    if (best >= c.perSizeCeilingMs) best = Math.min(best, timeBatch(call));
    expect(best).toBeLessThan(c.perSizeCeilingMs);
    return best;
  };
}

/** The best batch time of each size in ms, in order. More rounds are timed until `isClear`. */
export function bestTimingsAcrossSizes(
  c: GrowthCase,
  isClear: (best: readonly number[]) => boolean = () => true,
): number[] {
  const now = c.now ?? (() => performance.now());
  const timers = c.sizes.map((n) => batchTimer(c, n, now));
  const stopAt = now() + MEASURING_LIMIT_MS;
  let best: number[] = [];
  for (let round = 1; round <= MAX_ROUNDS; round += 1) {
    best = timers.map((timeBatch) => timeBatch());
    if (round >= MIN_ROUNDS && (isClear(best) || now() >= stopAt)) break;
  }
  return best;
}

function growthRatio(best: readonly number[]): number {
  return (best.at(-1) ?? 0) / Math.max(best[0] ?? 0, BASELINE_FLOOR_MS);
}

/** Asserts the curve described by `c` is linear, and returns the per-size timings for inspection. */
export function expectLinearGrowth(c: GrowthCase): number[] {
  const best = bestTimingsAcrossSizes(c, (b) => growthRatio(b) < LINEAR_GROWTH_MAX_RATIO);
  expect(growthRatio(best)).toBeLessThan(LINEAR_GROWTH_MAX_RATIO);
  return best;
}
