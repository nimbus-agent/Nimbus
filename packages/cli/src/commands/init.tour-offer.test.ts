import { afterEach, expect, test } from "bun:test";
import { CliExit } from "../lib/cli-exit.ts";
import { runInit, TOUR_HINT } from "./init.ts";
import { setupInitTests, withCiTrue, withCiUnset } from "./testing/init.test-helpers.ts";

const { fakeDeps } = setupInitTests();

// ------------------------------------------------- runInit: the tour offer

test("non-interactive: the tour is never offered, but the next-step line names it", async () => {
  const { deps, rec } = fakeDeps({ interactive: false });
  await runInit([], deps);
  expect(rec.confirmedTour).toBe(0);
  expect(rec.ranTour).toBe(0);
  // The "nimbus wow" mention here comes from `nextStepLines`, never from `TOUR_HINT` — nothing
  // threw, so the hook's catch never ran. Assert both so this can't pass on the wrong line.
  expect(rec.out.join("\n")).toContain("nimbus wow");
  expect(rec.out).not.toContain(TOUR_HINT);
});

test("interactive + yes: the tour runs exactly once, after offerLocalAuth", async () => {
  await withCiUnset(async () => {
    const { deps, rec } = fakeDeps({ interactive: true, confirmTourAnswer: true });
    await runInit([], deps);
    expect(rec.confirmedTour).toBe(1);
    expect(rec.ranTour).toBe(1);
    // An interactive run asks "What do you do?" first (the fake answers Engineering).
    expect(rec.order).toEqual(["pack.list", "offerLocalAuth", "confirmTour", "runTour"]);
    expect(process.exitCode ?? 0).toBe(0);
  });
});

test("interactive + no: the tour is not run, and the failure hint is not printed either", async () => {
  // The tour offer is itself CI-gated (finding 2 of the final review), so this must run with CI
  // unset for `confirmTour` to be reached at all — without it this test passed on a developer
  // shell only by accident, and would have silently asserted the wrong branch under `CI=true`.
  await withCiUnset(async () => {
    const { deps, rec } = fakeDeps({ interactive: true, confirmTourAnswer: false });
    await runInit([], deps);
    expect(rec.confirmedTour).toBe(1);
    expect(rec.ranTour).toBe(0);
    // A plain "no" throws nothing, so the hook's catch never runs — TOUR_HINT is for a FAILED
    // attempt, not a declined one.
    expect(rec.out).not.toContain(TOUR_HINT);
    expect(process.exitCode ?? 0).toBe(0);
  });
});

test("interactive + yes + runTour throws CliExit: the hint prints, exit code stays 0", async () => {
  await withCiUnset(async () => {
    const { deps, rec } = fakeDeps({
      interactive: true,
      confirmTourAnswer: true,
      runTourThrows: () => {
        throw new CliExit(1);
      },
    });
    await runInit([], deps);
    expect(rec.out).toContain(TOUR_HINT);
    expect(process.exitCode ?? 0).toBe(0);
  });
});

test("interactive + yes + runTour sets process.exitCode then throws a plain Error: hint prints, exit code stays 0", async () => {
  await withCiUnset(async () => {
    const { deps, rec } = fakeDeps({
      interactive: true,
      confirmTourAnswer: true,
      runTourThrows: () => {
        process.exitCode = 1;
        throw new Error("boom");
      },
    });
    await runInit([], deps);
    expect(rec.out).toContain(TOUR_HINT);
    expect(process.exitCode ?? 0).toBe(0);
  });
});

test("indexed with no demo symbol: the tour is never offered, since its own plan would come back empty too", async () => {
  await withCiUnset(async () => {
    const { deps, rec } = fakeDeps({
      interactive: true,
      confirmTourAnswer: true,
      demoSymbol: async () => null,
    });
    await runInit([], deps);
    expect(rec.confirmedTour).toBe(0);
    expect(rec.ranTour).toBe(0);
    expect(process.exitCode ?? 0).toBe(0);
    // The generic next-step block still names `nimbus wow` — only the offer itself is skipped.
    expect(rec.out.join("\n")).toContain("nimbus wow");
  });
});

test("CI=true skips the tour offer even with a demo symbol and interactive: true", async () => {
  await withCiTrue(async () => {
    const { deps, rec } = fakeDeps({ interactive: true, confirmTourAnswer: true });
    await runInit([], deps);
    expect(rec.confirmedTour).toBe(0);
    expect(rec.ranTour).toBe(0);
    expect(process.exitCode ?? 0).toBe(0);
  });
});

test("--no-sync (config-only) with interactive: true never offers the tour", async () => {
  const { deps, rec } = fakeDeps({ interactive: true, confirmTourAnswer: true });
  await runInit(["--no-sync"], deps);
  expect(rec.confirmedTour).toBe(0);
  expect(rec.ranTour).toBe(0);
});

test("confirmTour itself rejecting: the hint prints, exit code stays 0", async () => {
  await withCiUnset(async () => {
    const { deps, rec } = fakeDeps({
      interactive: true,
      confirmTour: async () => {
        throw new Error("prompt aborted");
      },
    });
    await runInit([], deps);
    expect(rec.out).toContain(TOUR_HINT);
    expect(rec.ranTour).toBe(0);
    expect(process.exitCode ?? 0).toBe(0);
  });
});

afterEach(() => {
  // Bun leaks process.exitCode across test files unless it is reset explicitly.
  process.exitCode = 0;
});
