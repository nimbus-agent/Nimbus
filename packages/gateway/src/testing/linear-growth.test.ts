import { describe, expect, test } from "bun:test";

import {
  bestTimingsAcrossSizes,
  expectLinearGrowth,
  type GrowthCase,
  LINEAR_GROWTH_MAX_RATIO,
} from "./linear-growth.ts";

const SIZES = [1_000, 2_000, 4_000, 8_000] as const;
const LARGEST = 8_000;

/**
 * A machine with a clock of its own: only work moves it. After every full slice of work, other
 * processes have the core for `awayMs`.
 */
function machine({ sliceMs = Number.POSITIVE_INFINITY, awayMs = 0 } = {}) {
  let clock = 0;
  let left = sliceMs;
  return {
    now: (): number => clock,
    /** `ms` of work, with the time the core is away in between. */
    work: (ms: number): void => {
      let todo = ms;
      while (todo >= left) {
        clock += left + awayMs;
        todo -= left;
        left = sliceMs;
      }
      clock += todo;
      left -= todo;
    },
    /** The core is away once, for `ms`. */
    stall: (ms: number): void => {
      clock += ms;
    },
  };
}

/** A case of `costMs(n)` per call on `m`; `onCall` sees every call, the untimed one included. */
function caseOn(
  m: ReturnType<typeof machine>,
  costMs: (n: number) => number,
  onCall: (n: number, nth: number) => void = () => undefined,
): GrowthCase {
  return {
    sizes: SIZES,
    repeats: 2,
    perSizeCeilingMs: 1_000,
    now: m.now,
    makeCall: (n) => {
      let nth = 0;
      return () => {
        nth += 1;
        onCall(n, nth);
        m.work(costMs(n));
      };
    },
  };
}

const linear = (n: number): number => n / 1_000;
const quadratic = (n: number): number => (n / 1_000) ** 2;

describe("expectLinearGrowth", () => {
  test("every batch works through the same amount of input", () => {
    const calls = new Map<number, number>();
    const m = machine();
    const timings = expectLinearGrowth(caseOn(m, linear, (n, nth) => calls.set(n, nth)));
    // Three rounds, and one untimed call each.
    expect([...calls]).toEqual([
      [1_000, 3 * 16 + 1],
      [2_000, 3 * 8 + 1],
      [4_000, 3 * 4 + 1],
      [8_000, 3 * 2 + 1],
    ]);
    expect(timings).toEqual([16, 16, 16, 16]);
  });

  test("a quadratic curve fails", () => {
    expect(() => expectLinearGrowth(caseOn(machine(), quadratic))).toThrow();
  });

  // The largest call alone outlasts a slice, the smallest fits into one several times over.
  test("a core that is away three quarters of the time changes neither verdict", () => {
    const busy = { sliceMs: 5, awayMs: 15 };
    // Each batch is 16 ms of work, so it loses the core three or four times.
    for (const ms of expectLinearGrowth(caseOn(machine(busy), linear))) {
      expect([61, 76]).toContain(ms);
    }
    expect(() => expectLinearGrowth(caseOn(machine(busy), quadratic))).toThrow();
  });

  test("one batch that lost the core does not count: the best one does", () => {
    const m = machine();
    let calls = 0;
    const timings = expectLinearGrowth(
      // Call 1 is the untimed one, then two in each batch: this is the third and last one.
      caseOn(m, linear, (n, nth) => {
        if (n !== LARGEST) return;
        calls = nth;
        if (nth === 6) m.stall(500);
      }),
    );
    expect(timings).toEqual([16, 16, 16, 16]);
    expect(calls).toBe(3 * 2 + 1);
  });

  test("a curve that is not clear after three rounds is timed again", () => {
    const m = machine();
    let batchesOfLargest = 0;
    const timings = expectLinearGrowth(
      // The largest size loses the core in each of its first six batches of two calls.
      caseOn(m, linear, (n, nth) => {
        if (n !== LARGEST || nth === 1 || nth % 2 === 1) return;
        batchesOfLargest += 1;
        if (batchesOfLargest <= 6) m.stall(500);
      }),
    );
    expect(batchesOfLargest).toBe(7);
    expect(timings).toEqual([16, 16, 16, 16]);
  });

  // A round takes 240 ms at a factor of 1. At 10 it takes 2.4 s, and the fourth passes the 10 s.
  test.each([
    [10, 1],
    [4, 10],
  ])("a curve that stays over the bound is given up after %i rounds (x%i)", (rounds, factor) => {
    let calls = 0;
    const m = machine();
    const c = caseOn(
      m,
      (n) => factor * quadratic(n),
      (n) => {
        if (n === LARGEST) calls += 1;
      },
    );
    expect(() => expectLinearGrowth({ ...c, perSizeCeilingMs: 10_000 })).toThrow();
    expect(calls).toBe(rounds * 2 + 1);
  });
});

describe("bestTimingsAcrossSizes", () => {
  test("two batches over the ceiling fail, both cut short, before a larger size runs at all", () => {
    const seen: number[] = [];
    const c = caseOn(
      machine(),
      (n) => (n / 1_000) ** 6,
      (n) => seen.push(n),
    );
    expect(() => bestTimingsAcrossSizes({ ...c, repeats: 10 })).toThrow();
    // 80 calls of 1 ms stay under the ceiling of 1,000 ms. Of 40 calls of 64 ms the first sixteen
    // are over it, so the batch ends there, both times.
    expect(seen.filter((n) => n === 1_000)).toHaveLength(1 + 80);
    expect(seen.filter((n) => n === 2_000)).toHaveLength(1 + 2 * 16);
    expect(seen).toHaveLength(81 + 33);
  });

  test("on the real clock the batches are timed too", () => {
    const spin = (ms: number): void => {
      const until = performance.now() + ms;
      while (performance.now() < until) {
        /* spin */
      }
    };
    const timings = bestTimingsAcrossSizes({
      sizes: [1, 2],
      repeats: 1,
      perSizeCeilingMs: 10_000,
      makeCall: (n) => () => spin(n),
    });
    expect(timings).toHaveLength(2);
    for (const ms of timings) expect(ms).toBeGreaterThanOrEqual(2);
  });
});

test("the bound lies between linear (1x) and quadratic (8x) growth", () => {
  expect(LINEAR_GROWTH_MAX_RATIO).toBeGreaterThan(2);
  expect(LINEAR_GROWTH_MAX_RATIO).toBeLessThan(6);
});
