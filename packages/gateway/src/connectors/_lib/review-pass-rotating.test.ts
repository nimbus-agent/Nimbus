import { describe, expect, test } from "bun:test";

import { RateLimitError, UnauthenticatedError } from "../../sync/types.ts";
import {
  fetchReviewJson,
  REVIEW_PASS_LIMITS,
  ReviewPassDeadlineError,
  type ReviewPassRun,
  runReviewPass,
  runRotatingPass,
} from "./review-pass.ts";

/**
 * `runRotatingPass` and `runReviewPass`, the per-PR loop and the pass wrapper the three forges share: which
 * outcomes stamp a visit time, which end the pass, and the pass deadline.
 */

/** A limiter granting `tokens` `tryAcquire`s in all. */
function limiter(tokens: number) {
  return {
    tryAcquire: () => Promise.resolve(tokens-- > 0),
    acquire: () => Promise.resolve(),
    penalise: () => {},
  } as unknown as Parameters<typeof runReviewPass>[1]["rateLimiter"];
}

function logs() {
  const warns: string[] = [];
  const infos: string[] = [];
  const logger = {
    warn: (o: unknown, m?: string) => warns.push(JSON.stringify(o) + String(m)),
    info: (o: unknown, m?: string) => infos.push(JSON.stringify(o) + String(m)),
    debug: () => {},
    error: () => {},
  } as unknown as Parameters<typeof runReviewPass>[1]["logger"];
  return { warns, infos, logger };
}

type Visit = (run: ReviewPassRun) => Promise<unknown>;

/** Runs one pass over PRs a..d, visit i spending/behaving as `visits[i]`; returns the stamped ids. */
async function pass(tokens: number, visits: Record<string, Visit>, deadlineMs?: number) {
  const { warns, infos, logger } = logs();
  const stamped: string[] = [];
  const { spent } = await runReviewPass(
    "github",
    { rateLimiter: limiter(tokens), logger },
    deadlineMs,
    async (run) => {
      await runRotatingPass({
        service: "github",
        logger,
        run,
        prs: Object.keys(visits),
        unit: "pr",
        visit: (id) => visits[id]?.(run) ?? Promise.resolve(),
        stamp: (id) => stamped.push(id),
      });
    },
  );
  return { stamped, spent, warns, infos };
}

/** Takes `n` tokens, as a visit fetching `n` pages would. */
const takes =
  (n: number): Visit =>
  async (run) => {
    for (let i = 0; i < n; i++) if (!(await run.budget.take())) return;
  };

describe("runRotatingPass", () => {
  test("complete, page-capped and failed visits all stamp; a skipped one is logged", async () => {
    const out = await pass(100, {
      complete: takes(3),
      pageCapped: takes(15),
      failed: async (run) => {
        await run.budget.take();
        throw new Error("HTTP 500");
      },
      after: takes(1),
    });
    expect(out.stamped).toEqual(["complete", "pageCapped", "failed", "after"]);
    expect(out.warns.some((w) => w.includes("pr_skipped"))).toBe(true);
  });

  test("a budget stop mid-visit stamps nothing for that PR and ends the pass", async () => {
    const out = await pass(4, { a: takes(3), b: takes(3), c: takes(1) });
    expect(out.stamped).toEqual(["a"]);
    expect(out.spent).toBe(4);
  });

  test("the 60-request cap is a budget stop of its own, with far fewer than 20 PRs", async () => {
    const out = await pass(1000, { a: takes(25), b: takes(25), c: takes(25), d: takes(1) });
    expect(out.spent).toBe(REVIEW_PASS_LIMITS.requests);
    expect(out.stamped).toEqual(["a", "b"]);
  });

  test("a dry budget stays dry: a limiter that refills does not resume the pass", async () => {
    let n = 0;
    const flaky = {
      tryAcquire: () => Promise.resolve(n++ !== 1), // misses once, then grants again
      acquire: () => Promise.resolve(),
    } as unknown as Parameters<typeof runReviewPass>[1]["rateLimiter"];
    const stamped: string[] = [];
    const { spent } = await runReviewPass(
      "github",
      { rateLimiter: flaky, logger: logs().logger },
      undefined,
      (run) =>
        runRotatingPass({
          service: "github",
          logger: logs().logger,
          run,
          prs: ["a", "b"],
          unit: "pr",
          visit: async () => {
            for (let i = 0; i < 3; i++) await run.budget.take();
          },
          stamp: (id) => stamped.push(id),
        }),
    );
    expect(spent).toBe(1);
    expect(stamped).toEqual([]);
  });

  for (const err of [new RateLimitError(new Date(), "slow"), new UnauthenticatedError("revoked")]) {
    test(`a ${err.name} ends the pass without stamping the PR it hit`, async () => {
      const out = await pass(100, {
        a: takes(1),
        b: () => Promise.reject(err),
        c: takes(1),
      });
      expect(out.stamped).toEqual(["a"]);
      expect(out.warns.some((w) => w.includes("ended early"))).toBe(true);
    });
  }
});

describe("the pass deadline", () => {
  test("a visit cut by the deadline is not stamped, and the pass ends with an info line, not a warning", async () => {
    const hang: Visit = async (run) => {
      await run.budget.take();
      await new Promise<void>((_resolve, reject) => {
        run.signal.addEventListener("abort", () => reject(new ReviewPassDeadlineError("x")));
      });
    };
    const started = Date.now();
    const out = await pass(100, { a: takes(1), b: hang, c: takes(1) }, 30);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(out.stamped).toEqual(["a"]);
    expect(out.warns).toEqual([]);
    expect(out.infos.some((i) => i.includes("deadline"))).toBe(true);
  });

  test("after the deadline the budget refuses every take", async () => {
    const out = await pass(
      100,
      {
        a: async (run) => {
          await new Promise((r) => setTimeout(r, 60));
          await takes(1)(run);
        },
        b: takes(1),
      },
      20,
    );
    expect(out.spent).toBe(0);
    expect(out.stamped).toEqual([]);
  });

  test("fetchReviewJson maps an abort by the pass signal to ReviewPassDeadlineError", async () => {
    const real = globalThis.fetch;
    globalThis.fetch = ((_u: unknown, init?: RequestInit) =>
      new Promise((_r, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("x", "AbortError")));
      })) as unknown as typeof fetch;
    try {
      const signal = AbortSignal.timeout(20);
      const spec = {
        label: "T",
        service: "github" as const,
        headers: {},
        nextUrl: () => null,
        signal,
      };
      let caught: unknown;
      try {
        await fetchReviewJson({ rateLimiter: limiter(1) }, spec, "https://api.x/a");
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ReviewPassDeadlineError);
    } finally {
      globalThis.fetch = real;
    }
  });
});
