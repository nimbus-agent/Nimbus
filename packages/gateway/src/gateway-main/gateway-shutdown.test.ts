import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";

import type { RunningChange } from "../connectors/lazy-mesh/iac-runner.ts";
import { GatewayShutdown, type GatewayShutdownDeps } from "./gateway-shutdown.ts";

const APPLY: RunningChange = { what: "Terraform apply", startedAt: 1_000 };

/** Everything the shutdown touches, writing its steps down. A step named in `failing` throws. */
function harness(running: readonly RunningChange[] = [], failing: readonly string[] = []) {
  const steps: string[] = [];
  const logged: string[] = [];
  const changes = [...running];
  const step = (name: string): void => {
    steps.push(name);
    if (failing.includes(name)) throw new Error(`${name} failed`);
  };
  const asyncStep = (name: string) => async (): Promise<void> => {
    await Promise.resolve();
    step(name);
  };
  const deps: GatewayShutdownDeps = {
    changes: {
      runningChanges: () => changes,
      refuseNewChanges: () => step("refuse new changes"),
      stop: asyncStep("end the running change"),
    },
    lifecycle: { stop: () => step("diagnostics") },
    schedulers: [
      { retire: asyncStep("briefing") },
      undefined, // not built on a demo gateway
      { retire: asyncStep("drift") },
    ],
    disposeSidecars: () => step("sidecars"),
    syncScheduler: { stop: asyncStep("syncs") },
    drainToolgen: asyncStep("toolgen"),
    ipc: { stop: asyncStep("ipc") },
    mesh: { disconnect: asyncStep("mesh") },
    index: { close: () => step("index") },
    removeStateFile: () => step("state file"),
    exit: (code) => step(`exit ${String(code)}`),
    log: (line) => logged.push(line),
  };
  return { deps, shutdown: new GatewayShutdown(deps), steps, logged, changes };
}

const ORDER = [
  "refuse new changes",
  "diagnostics",
  "briefing",
  "drift",
  "sidecars",
  "syncs",
  "toolgen",
  "ipc",
  "mesh",
  "index",
  "state file",
  "exit 0",
];

describe("the shutdown", () => {
  test("runs every step in its order, once, however often it is asked for", async () => {
    const { shutdown, steps, logged } = harness();
    const first = shutdown.run("SIGTERM");
    await Promise.all([first, shutdown.run("SIGINT")]);
    await shutdown.run("SIGTERM");
    expect(steps).toEqual(ORDER);
    expect(logged).toEqual(["[gateway] SIGTERM — shutting down"]);
  });

  test.each(
    ORDER.filter((s) => !["refuse new changes", "diagnostics", "ipc"].includes(s)).slice(0, -2),
  )("a failure of '%s' does not keep the next steps from running", async (failing) => {
    const { shutdown, steps } = harness([], [failing]);
    await shutdown.run("SIGTERM");
    expect(steps).toEqual(ORDER);
  });

  test("every scheduler is told to retire before the first of them is waited for", async () => {
    const { deps, steps } = harness();
    const draining = Promise.withResolvers<void>();
    const told: string[] = [];
    const scheduler = (name: string, done: Promise<void>) => ({
      retire: (): Promise<void> => {
        told.push(name);
        return done;
      },
    });
    const shutdown = new GatewayShutdown({
      ...deps,
      schedulers: [
        scheduler("briefing", draining.promise),
        scheduler("workflows", Promise.resolve()),
        scheduler("drift", Promise.resolve()),
      ],
    });
    const over = shutdown.run("SIGTERM");
    await new Promise((res) => setTimeout(res, 20));
    expect(told).toEqual(["briefing", "workflows", "drift"]);
    expect(steps).not.toContain("syncs"); // the briefing is still draining
    draining.resolve();
    await over;
    expect(steps.at(-1)).toBe("exit 0");
  });

  test("a socket that does not close still lets go of the children, the index and the state file", async () => {
    const { shutdown, steps } = harness([], ["ipc"]);
    await expect(shutdown.run("SIGTERM")).rejects.toThrow("ipc failed");
    expect(steps).toEqual(ORDER.slice(0, -1));
  });

  test("a signal does not ask: a running change gets what the runner's stop gives it", async () => {
    const { shutdown, steps } = harness([APPLY]);
    await shutdown.run("SIGTERM");
    expect(steps).toEqual(ORDER);
  });
});

describe("a stop that was asked for", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  /** Lets the shutdown's steps run; they wait for nothing but each other. */
  async function drain(): Promise<void> {
    for (let i = 0; i < 100; i += 1) await Promise.resolve();
  }

  test("is answered first and then runs, refusing new changes from the answer on", async () => {
    const { shutdown, steps, logged } = harness();
    expect(shutdown.request(false)).toEqual({ stopping: true, changes: [] });
    expect(steps).toEqual(["refuse new changes"]);
    jest.advanceTimersByTime(1_000);
    await drain();
    expect(steps).toEqual(["refuse new changes", ...ORDER]);
    expect(logged).toEqual(["[gateway] stop requested — shutting down"]);
  });

  test("is refused while an approved change runs, and changes nothing", async () => {
    const { shutdown, steps, logged, changes } = harness([APPLY]);
    expect(shutdown.request(false)).toEqual({ stopping: false, changes: [APPLY] });
    jest.advanceTimersByTime(60_000);
    await drain();
    expect(steps).toEqual([]);
    expect(logged).toEqual(["[gateway] stop refused: Terraform apply is running"]);

    changes.length = 0; // it is done
    expect(shutdown.request(false)).toEqual({ stopping: true, changes: [] });
  });

  test("with force ends the running change at once, not after the steps before it", async () => {
    const { shutdown, steps } = harness([APPLY]);
    expect(shutdown.request(true)).toEqual({ stopping: true, changes: [APPLY] });
    await drain();
    expect(steps).toEqual(["refuse new changes", "end the running change"]);
    jest.advanceTimersByTime(1_000);
    await drain();
    expect(steps.slice(2)).toEqual(ORDER);
  });

  test("with force and nothing running is a plain stop", async () => {
    const { shutdown, steps } = harness();
    expect(shutdown.request(true)).toEqual({ stopping: true, changes: [] });
    await drain();
    expect(steps).toEqual(["refuse new changes"]);
  });

  test("asked again while it runs says so, names the change, and starts nothing twice", async () => {
    const { shutdown, steps } = harness([APPLY]);
    const running = shutdown.run("SIGTERM");
    expect(shutdown.request(false)).toEqual({ stopping: true, changes: [APPLY] });
    jest.advanceTimersByTime(1_000);
    await running;
    expect(steps.filter((s) => s === "syncs")).toEqual(["syncs"]);
    expect(steps).not.toContain("end the running change");
  });

  test("force after a signal still ends the change now", async () => {
    const { shutdown, steps } = harness([APPLY]);
    const running = shutdown.run("SIGTERM");
    expect(shutdown.request(true)).toEqual({ stopping: true, changes: [APPLY] });
    await running;
    expect(steps.filter((s) => s === "end the running change")).toHaveLength(1);
    expect(steps.filter((s) => s === "exit 0")).toHaveLength(1);
  });

  test("a change that could not be ended does not stop the shutdown", async () => {
    const { shutdown, steps } = harness([APPLY], ["end the running change"]);
    shutdown.request(true);
    jest.advanceTimersByTime(1_000);
    await drain();
    expect(steps.at(-1)).toBe("exit 0");
  });
});
