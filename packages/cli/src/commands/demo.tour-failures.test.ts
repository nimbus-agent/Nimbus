import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { CliExit } from "../lib/cli-exit.ts";
import type { TourRunners } from "../lib/run-tour.ts";
import { runDemo } from "./demo.ts";
import { fakeDeps, originalExitCode } from "./testing/demo.test-helpers.ts";

afterEach(() => {
  process.exitCode = originalExitCode;
});

describe("runDemo", () => {
  test.each([[[] as string[]], [["--no-tour"]]])(
    "%p fires the page exactly once, after the second start and before any tour step",
    async (args) => {
      const { deps, calls, out } = fakeDeps();
      await runDemo(args, deps);
      expect(calls.filter((c) => c === "firePage")).toHaveLength(1);
      const fire = calls.indexOf("firePage");
      expect(calls.lastIndexOf("start")).toBe(fire - 1);
      const firstStep = calls.findIndex((c) => c.startsWith("oncall("));
      if (firstStep >= 0) expect(fire).toBeLessThan(firstStep);
      expect(out.join("")).toContain(
        "A page just fired: P1 on payment-service. Its brief was assembled before anyone asked.",
      );
    },
  );

  test.each([[[] as string[]], [["--no-tour"]]])(
    "%p: a firePage rejection is reported, stops the demo gateway, and exits 1 without touring",
    async (args) => {
      const { deps, calls, err } = fakeDeps({
        firePage: async () => {
          calls.push("firePage");
          throw new Error("boom");
        },
      });
      await expect(runDemo(args, deps)).rejects.toMatchObject({ name: "CliExit", code: 1 });
      expect(calls).toEqual([
        "stop",
        "removeDir(demo-root)",
        "start",
        "seed",
        "stop",
        "start",
        "firePage",
        "stop",
      ]);
      expect(err.join("")).toContain("boom");
    },
  );

  test("a non-Error firePage rejection is stringified into the page error, not dropped", async () => {
    const { deps, calls, err } = fakeDeps({
      firePage: () => {
        calls.push("firePage");
        return Promise.reject("socket hang up");
      },
    });
    await expect(runDemo(["--no-tour"], deps)).rejects.toMatchObject({ name: "CliExit", code: 1 });
    expect(err.join("")).toBe("The demo page could not be fired: socket hang up\n");
    expect(calls.slice(-2)).toEqual(["firePage", "stop"]);
  });

  test("a firePage rejection whose cleanup stop ALSO fails still exits 1 with the page error", async () => {
    let n = 0;
    const { deps, calls, err } = fakeDeps({
      stop: async () => {
        calls.push("stop");
        n += 1;
        if (n > 2) throw new Error("stop failed");
        return "stopped";
      },
      firePage: async () => {
        calls.push("firePage");
        throw new Error("boom");
      },
    });
    await expect(runDemo(["--no-tour"], deps)).rejects.toMatchObject({ name: "CliExit", code: 1 });
    expect(calls.slice(-2)).toEqual(["firePage", "stop"]);
    expect(err.join("")).toContain("boom");
    expect(err.join("")).not.toContain("stop failed");
  });

  test("a page that pushed no brief says so without a failure marker, still tours, then CliExit(1)", async () => {
    const { deps, calls, out } = fakeDeps({
      firePage: async () => {
        calls.push("firePage");
        return { incidentId: "pagerduty:PDEMO412", push: { selected: 0, ok: 0, failed: 0 } };
      },
    });
    await expect(runDemo([], deps)).rejects.toMatchObject({ name: "CliExit", code: 1 });
    const joined = out.join("");
    expect(joined).toContain("A page just fired, but no brief was pushed");
    for (const marker of ["ERR_", "Gateway is not running", "No LLM provider available"]) {
      expect(joined).not.toContain(marker);
    }
    expect(calls).toContain("oncall(pushed)");
    expect(joined).toContain("The demo gateway is still running");
  });

  test("a failing step still runs the others, prints the panel and the closing block, then CliExit(1)", async () => {
    const { deps, calls, out } = fakeDeps();
    const failing: TourRunners = {
      ...deps.runners,
      why: async () => {
        calls.push("why(boom)");
        throw new CliExit(2);
      },
    };
    const run = runDemo([], { ...deps, runners: failing });
    await expect(run).rejects.toMatchObject({ name: "CliExit", code: 1 });

    expect(calls).toEqual([
      "stop",
      "removeDir(demo-root)",
      "start",
      "seed",
      "stop",
      "start",
      "firePage",
      "oncall(pushed)",
      "why(boom)",
      "owners(src/retry)",
      "locality",
      "prove(1000,2000)",
    ]);
    const joined = out.join("");
    expect(joined).toContain("── [3/4] Who owns this code");
    expect(joined).toContain("Listeners the gateway has open right now:");
    expect(joined).toContain("The demo gateway is still running");
  });

  test("a failed prove call still prints the panel and the closing block, then CliExit(1)", async () => {
    const { deps, out } = fakeDeps({
      prove: async () => {
        throw new Error("boom");
      },
    });
    const run = runDemo([], deps);
    await expect(run).rejects.toMatchObject({ name: "CliExit", code: 1 });

    const joined = out.join("");
    expect(joined).toContain("Listeners the gateway has open right now:");
    expect(joined).toContain("proof unavailable — the egress.proveWindow call failed: boom");
    expect(joined).not.toContain("in the covered classes:");
    expect(joined).toContain("The demo gateway is still running");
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
