import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { DemoGatewayUnresponsiveError, parseDemoArgs, runDemo } from "./demo.ts";
import {
  demoPaths,
  fakeDeps,
  LOCALITY,
  originalExitCode,
  SEED,
} from "./testing/demo.test-helpers.ts";

afterEach(() => {
  process.exitCode = originalExitCode;
});

describe("runDemo", () => {
  test("(g) refuses when paths.demo is not true — internal error, never a real root", async () => {
    const { demo: _demo, ...nonDemoPaths } = demoPaths();
    const { deps } = fakeDeps({ paths: () => nonDemoPaths });
    await expect(runDemo([], deps)).rejects.toThrow(/NIMBUS_DEMO not set/);
  });

  test("(a) default run: stop, removeDir(demo root), start, seed, stop, start, the 3-step tour, then the panel", async () => {
    const { deps, calls, out } = fakeDeps();
    await runDemo([], deps);

    expect(calls).toEqual([
      "stop",
      "removeDir(demo-root)",
      "start",
      "seed",
      "stop",
      "start",
      "firePage",
      "oncall(pushed)",
      "why(src/retry/backoff.ts:42)",
      "owners(src/retry)",
      "locality",
      "prove(1000,2000)",
    ]);

    const joined = out.join("");
    // The panel is step 4 of 4 — the total reaches the brief headers through `runTour`, so all
    // four say `/4`.
    expect(joined).toContain("── [1/4] On-call triage");
    expect(joined).toContain("── [2/4] Why this line changed");
    expect(joined).toContain("── [3/4] Who owns this code");
    expect(joined).toContain("── [4/4] Where your data is");

    const oncallIdx = joined.indexOf("$ nimbus --demo oncall pushed");
    const whyIdx = joined.indexOf("$ nimbus --demo why src/retry/backoff.ts:42");
    const ownersIdx = joined.indexOf("$ nimbus --demo owners src/retry");
    expect(oncallIdx).toBeGreaterThan(-1);
    expect(oncallIdx).toBeLessThan(whyIdx);
    expect(whyIdx).toBeLessThan(ownersIdx);

    // The panel prints after the last brief and BEFORE the closing block, which stays last — the
    // release gate requires the output to END with the `Stop it with` line.
    const panelIdx = joined.indexOf("Listeners the gateway has open right now:");
    const closingIdx = joined.indexOf("The demo gateway is still running");
    expect(ownersIdx).toBeLessThan(panelIdx);
    expect(panelIdx).toBeLessThan(closingIdx);
    expect(joined.trimEnd().endsWith("remove everything with `nimbus demo reset`.")).toBe(true);
  });

  test("(a) the proof window is exactly the GATEWAY's t0..t1, never a CLI-side clock", async () => {
    const { deps, proveWindows } = fakeDeps();
    await runDemo([], deps);
    expect(proveWindows).toEqual([[SEED.t0, LOCALITY.t1]]);
  });

  test("(b) --no-tour runs no step and makes no locality or prove call", async () => {
    const { deps, calls, out } = fakeDeps();
    await runDemo(["--no-tour"], deps);

    expect(calls).toEqual([
      "stop",
      "removeDir(demo-root)",
      "start",
      "seed",
      "stop",
      "start",
      "firePage",
    ]);
    const joined = out.join("");
    expect(joined).not.toContain("[1/4]");
    expect(joined).not.toContain("Where your data is");
    expect(joined).not.toContain("Listeners the gateway has open right now:");
  });

  test("a clean tour prints the zero-egress proof line and resolves", async () => {
    const { deps, out } = fakeDeps();
    await expect(runDemo([], deps)).resolves.toBeUndefined();
    expect(out.join("")).toContain(
      "outbound egress events during this tour, in the covered classes: 0",
    );
  });

  test("(c) `stop` calls only stop", async () => {
    const { deps, calls, out } = fakeDeps();
    await runDemo(["stop"], deps);
    expect(calls).toEqual(["stop"]);
    expect(out.join("")).toContain("Demo gateway stopped.");
  });

  test("(c) `stop` when nothing was running reports that instead", async () => {
    const { deps, out } = fakeDeps({ stop: async () => "not-running" });
    await runDemo(["stop"], deps);
    expect(out.join("")).toContain("No demo gateway was running.");
  });

  test("(d) `reset` calls stop then removeDir", async () => {
    const { deps, calls, out } = fakeDeps();
    await runDemo(["reset"], deps);
    expect(calls).toEqual(["stop", "removeDir(demo-root)"]);
    expect(out.join("")).toContain("Demo root removed: demo-root");
  });

  test("(e) a failing first start stops the flow before seed", async () => {
    const { deps, calls } = fakeDeps({
      start: async () => {
        calls.push("start");
        return false;
      },
    });
    await runDemo([], deps);
    expect(calls).toEqual(["stop", "removeDir(demo-root)", "start"]);
  });

  test("(e) a failing SECOND start stops the flow before the tour", async () => {
    let n = 0;
    const { deps, calls } = fakeDeps({
      start: async () => {
        calls.push("start");
        n += 1;
        return n < 2;
      },
    });
    await runDemo([], deps);
    expect(calls).toEqual(["stop", "removeDir(demo-root)", "start", "seed", "stop", "start"]);
  });

  test.each([
    [["bogus"]],
    [["--no-tour", "stop"]],
    [["stop", "--no-tour"]],
    [["reset", "now"]],
    [["stop", "stop"]],
    [["--no-tour", "--no-tour"]],
    [["--json"]],
  ])(
    "(f) %p is refused with the usage text before anything is stopped, deleted or started",
    async (args) => {
      let pathsCalls = 0;
      const { deps, calls, out } = fakeDeps({
        paths: () => {
          pathsCalls += 1;
          return demoPaths();
        },
      });
      await expect(runDemo(args, deps)).rejects.toThrow(
        /Usage: nimbus demo \[--no-tour\] \| nimbus demo stop \| nimbus demo reset/,
      );
      expect(calls).toEqual([]);
      expect(out).toEqual([]);
      expect(pathsCalls).toBe(0);
    },
  );

  test("(f) parseDemoArgs accepts exactly the four valid forms", () => {
    expect(parseDemoArgs([])).toBe("run");
    expect(parseDemoArgs(["--no-tour"])).toBe("run-no-tour");
    expect(parseDemoArgs(["stop"])).toBe("stop");
    expect(parseDemoArgs(["reset"])).toBe("reset");
    expect(() => parseDemoArgs(["reset", "--no-tour"])).toThrow(/Unexpected arguments/);
  });

  const UNRESPONSIVE = { status: "unresponsive", pid: 4242 } as const;

  test.each([[[] as string[]], [["--no-tour"]], [["reset"]], [["stop"]]])(
    "(h) %p aborts on an unresponsive demo gateway without deleting or starting anything",
    async (args) => {
      const { deps, calls, out } = fakeDeps({
        stop: async () => {
          calls.push("stop");
          return UNRESPONSIVE;
        },
      });
      const err = await runDemo(args, deps).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(DemoGatewayUnresponsiveError);
      expect((err as Error).message).toContain("pid 4242");
      expect((err as Error).message).toContain("end that process, then rerun `nimbus demo`");
      expect(calls).toEqual(["stop"]);
      expect(out).toEqual([]);
    },
  );

  test("(h) an unresponsive gateway at the post-seed restart aborts before the second start", async () => {
    let n = 0;
    const { deps, calls } = fakeDeps({
      stop: async () => {
        calls.push("stop");
        n += 1;
        return n === 1 ? "not-running" : UNRESPONSIVE;
      },
    });
    await expect(runDemo([], deps)).rejects.toThrow(DemoGatewayUnresponsiveError);
    expect(calls).toEqual(["stop", "removeDir(demo-root)", "start", "seed", "stop"]);
  });

  test("(i) a failed seed stops the gateway it started, then rethrows the seed error", async () => {
    const seedError = new Error("ERR_DEMO_ALREADY_SEEDED: boom");
    const { deps, calls } = fakeDeps({
      seed: async () => {
        calls.push("seed");
        throw seedError;
      },
    });
    const err = await runDemo(["--no-tour"], deps).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBe(seedError);
    expect(calls).toEqual(["stop", "removeDir(demo-root)", "start", "seed", "stop"]);
  });

  test("(i) a failed seed whose cleanup stop ALSO fails still reports the seed error", async () => {
    const seedError = new Error("seed failed");
    let n = 0;
    const { deps, calls } = fakeDeps({
      stop: async () => {
        calls.push("stop");
        n += 1;
        if (n > 1) throw new Error("stop failed");
        return "not-running";
      },
      seed: async () => {
        calls.push("seed");
        throw seedError;
      },
    });
    await expect(runDemo([], deps)).rejects.toBe(seedError);
    expect(calls).toEqual(["stop", "removeDir(demo-root)", "start", "seed", "stop"]);
  });
});

// ── The production deps ──────────────────────────────────────────────────────────────────────
// Every case below runs on a fresh directory under the OS temp dir, or refuses before any path is
// touched. None reaches the real install: no case resolves a real root and then does I/O on it,
// and none can spawn a gateway (the one `start` case refuses at path resolution, its first line).

const tempRoots: string[] = [];
afterAll(() => {
  for (const r of tempRoots) rmSync(r, { recursive: true, force: true });
});
