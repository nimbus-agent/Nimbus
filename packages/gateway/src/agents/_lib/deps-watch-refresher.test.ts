import { describe, expect, test } from "bun:test";

import type { DepsWatchPassCounts } from "./deps-watch.ts";
import {
  createDepsWatchRefresher,
  DEPS_WATCH_DEBOUNCE_MS,
  DEPS_WATCH_TRIGGER_SERVICE,
} from "./deps-watch-refresher.ts";

const COUNTS: DepsWatchPassCounts = { evaluated: 0, alerted: 0, deferred: 0, firstRun: false };
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Poll until `done()` (a slow CI runner may take far longer than the debounce), up to 10 s. */
async function waitFor(done: () => boolean): Promise<void> {
  for (const end = Date.now() + 10_000; !done() && Date.now() < end; ) await tick(10);
}

function harness(demo: boolean, fail = false) {
  const runs: AbortSignal[] = [];
  const errors: unknown[] = [];
  const r = createDepsWatchRefresher({
    demo,
    debounceMs: 5,
    runPass: (signal) => {
      runs.push(signal);
      return fail ? Promise.reject(new Error("boom")) : Promise.resolve(COUNTS);
    },
    onError: (e) => errors.push(e),
  });
  return { r, runs, errors };
}

describe("createDepsWatchRefresher (W8)", () => {
  test("a github sync arms one debounced pass; a burst coalesces; other services do nothing", async () => {
    expect(DEPS_WATCH_TRIGGER_SERVICE).toBe("github");
    expect(DEPS_WATCH_DEBOUNCE_MS).toBeGreaterThan(0);
    const { r, runs } = harness(false);
    r.onSync("gitlab");
    r.onSync("pagerduty");
    await tick(20);
    expect(runs).toHaveLength(0);
    r.onSync("github");
    r.onSync("github");
    r.onSync("github");
    await waitFor(() => runs.length > 0);
    await tick(20);
    expect(runs).toHaveLength(1);
    r.stop();
  });

  test("never arms a pass on a demo gateway", async () => {
    const { r, runs } = harness(true);
    r.onSync("github");
    await tick(20);
    expect(runs).toHaveLength(0);
    r.stop();
  });

  test("stop() cancels a pending pass; a failed pass goes to onError and never throws", async () => {
    const stopped = harness(false);
    stopped.r.onSync("github");
    stopped.r.stop();
    await tick(20);
    expect(stopped.runs).toHaveLength(0);
    const failing = harness(false, true);
    failing.r.onSync("github");
    await waitFor(() => failing.errors.length > 0);
    expect(failing.errors).toHaveLength(1);
    failing.r.stop();
    expect(failing.runs[0]?.aborted).toBe(true);
  });

  test("with no onError and the default debounce, a trigger is accepted and stop() clears it", async () => {
    let runs = 0;
    const r = createDepsWatchRefresher({
      demo: false,
      runPass: () => {
        runs += 1;
        return Promise.resolve(COUNTS);
      },
    });
    expect(() => r.onSync("github")).not.toThrow();
    r.stop();
    await tick(20);
    expect(runs).toBe(0);
  });

  test("a failed pass with no onError is swallowed", async () => {
    let runs = 0;
    const r = createDepsWatchRefresher({
      demo: false,
      debounceMs: 5,
      runPass: () => {
        runs += 1;
        return Promise.reject(new Error("boom"));
      },
    });
    r.onSync("github");
    await waitFor(() => runs > 0);
    await tick(10);
    r.stop();
    expect(runs).toBe(1);
  });
});
