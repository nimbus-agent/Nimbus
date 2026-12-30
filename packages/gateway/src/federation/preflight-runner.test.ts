import { expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isExtensionBaselineEnvKey } from "../extensions/spawn-env.ts";
import { createSandboxRunner, type SandboxRunner } from "../platform/sandbox/index.ts";
import { awaitHoldingEventLoop } from "../testing/hold-event-loop.ts";
import { runPreflightCommand } from "./preflight-runner.ts";

function fakeChild(exitCode: number, delayMs = 0): ChildProcess {
  const ee = new EventEmitter() as EventEmitter & { kill: () => void };
  let killed = false;
  ee.kill = () => {
    killed = true;
  };
  if (delayMs === 0) {
    queueMicrotask(() => ee.emit("exit", exitCode));
  } else {
    setTimeout(() => {
      if (!killed) ee.emit("exit", exitCode);
    }, delayMs).unref?.();
  }
  return ee as unknown as ChildProcess;
}

function fakeRunner(spawn: SandboxRunner["spawn"]): () => Promise<SandboxRunner> {
  return async () => ({
    platform: "linux",
    isFullyActive: () => true,
    degradedReason: () => null,
    canConfine: () => null,
    spawn,
  });
}

const cfg = { command: "bun", args: ["test"], cwd: "/srv/x", timeoutSeconds: 1 };

test("exit 0 → passed, env carries ref + surface", async () => {
  let seenEnv: Record<string, string> = {};
  const r = await runPreflightCommand(
    cfg,
    { ref: "HEAD", changedSurface: ["a.ts", "b.ts"] },
    {
      createRunner: fakeRunner((_cmd, _args, opts) => {
        seenEnv = opts.env;
        return fakeChild(0);
      }),
      now: () => 0,
    },
  );
  expect(r.passed).toBe(true);
  expect(seenEnv["NIMBUS_PREFLIGHT_REF"]).toBe("HEAD");
  expect(seenEnv["NIMBUS_PREFLIGHT_SURFACE"]).toBe("a.ts,b.ts");
  // The I1 baseline and nothing else of the gateway's environment.
  const own = ["NIMBUS_PREFLIGHT_REF", "NIMBUS_PREFLIGHT_SURFACE"];
  expect(seenEnv["PATH"]).toBe(process.env["PATH"]);
  expect(
    Object.keys(seenEnv).filter((k) => !own.includes(k) && !isExtensionBaselineEnvKey(k)),
  ).toEqual([]);
});

test("non-zero exit → not passed", async () => {
  const r = await runPreflightCommand(
    cfg,
    { ref: "HEAD", changedSurface: [] },
    { createRunner: fakeRunner(() => fakeChild(1)), now: () => 0 },
  );
  expect(r.passed).toBe(false);
  expect(r.summary).toContain("failed");
});

test("timeout kills the process and reports timed out", async () => {
  let killed = false;
  // The fake child would not exit for 10 s, so ONLY awaitExit's 50 ms kill timer can settle this
  // run, and that timer is unref'd. In production that changes nothing: the real child is a ref'd
  // handle until it exits, so the loop stays alive and the timer fires. The fake holds nothing (its
  // own exit timer is unref'd too), and under Bun 1.3 on Windows an unref'd timer never fires while
  // nothing is ref'd: awaited bare, this file hangs when it runs alone (see
  // testing/hold-event-loop.ts). The hold stands in for the real child's handle; the kill timer is
  // still what times the run out.
  const run = runPreflightCommand(
    { ...cfg, timeoutSeconds: 0.05 },
    { ref: "HEAD", changedSurface: [] },
    {
      createRunner: fakeRunner(() => {
        const c = fakeChild(0, 10_000) as ChildProcess & { kill: () => void };
        const origKill = c.kill.bind(c);
        c.kill = () => {
          killed = true;
          origKill();
          return true;
        };
        return c;
      }),
      now: () => 0,
    },
  );
  const r = await awaitHoldingEventLoop(run);
  expect(r.passed).toBe(false);
  expect(r.summary).toContain("timed out");
  expect(killed).toBe(true);
});

test("spawn throwing → could not run", async () => {
  const r = await runPreflightCommand(
    cfg,
    { ref: "HEAD", changedSurface: [] },
    {
      createRunner: fakeRunner(() => {
        throw new Error("boom");
      }),
      now: () => 0,
    },
  );
  expect(r.passed).toBe(false);
  expect(r.summary).toContain("could not run");
});

test("a command that was killed has no exit code: not passed", async () => {
  const r = await runPreflightCommand(
    cfg,
    { ref: "HEAD", changedSurface: [] },
    {
      // emit the exit INSIDE the spawn thunk (after createRunner resolved) so the listener
      // attached by awaitExit is already in place — mirrors fakeChild's scheduling.
      createRunner: fakeRunner(() => {
        const ee = new EventEmitter() as EventEmitter & { kill: () => void };
        ee.kill = () => {};
        queueMicrotask(() => ee.emit("exit", null));
        return ee as unknown as ChildProcess;
      }),
      now: () => 0,
    },
  );
  expect(r.passed).toBe(false);
  expect(r.summary).toBe("stopped before it finished");
});

test("a command that cannot start → could not run, at once", async () => {
  const r = await runPreflightCommand(
    { ...cfg, timeoutSeconds: 60 },
    { ref: "HEAD", changedSurface: [] },
    {
      createRunner: fakeRunner(() => {
        const ee = new EventEmitter() as EventEmitter & { kill: () => void };
        ee.kill = () => {};
        queueMicrotask(() => ee.emit("error", new Error("ENOENT")));
        return ee as unknown as ChildProcess;
      }),
      now: () => 0,
    },
  );
  expect(r.passed).toBe(false);
  expect(r.summary).toBe("preflight could not run");
});

test("a relative cwd is resolved to an absolute sandbox root", async () => {
  let seenCwd = "";
  const r = await runPreflightCommand(
    { command: "bun", args: ["test"], cwd: "rel/dir", timeoutSeconds: 1 },
    { ref: "HEAD", changedSurface: [] },
    {
      createRunner: fakeRunner((_cmd, _args, opts) => {
        seenCwd = opts.cwd;
        return fakeChild(0);
      }),
      now: () => 0,
    },
  );
  expect(r.passed).toBe(true);
  expect(isAbsolute(seenCwd)).toBe(true);
  expect(seenCwd.replaceAll("\\", "/")).toContain("rel/dir");
});

test("omitting deps.now falls back to the real clock and reports a non-negative duration", async () => {
  // No hold needed here, whatever timeoutSeconds is: the exit arrives on a microtask, so awaitExit
  // clears its unref'd kill timer before anything waits on it. A long timer left pending, or one
  // cleared, never spins `bun test` on Windows — only AWAITING a promise that nothing ref'd can
  // settle does (see the timeout test above).
  const r = await runPreflightCommand(
    { command: "bun", args: ["test"], cwd: "/srv/x", timeoutSeconds: 0.01 },
    { ref: "HEAD", changedSurface: [] },
    { createRunner: fakeRunner(() => fakeChild(0)) },
  );
  expect(r.passed).toBe(true);
  expect(r.durationMs).toBeGreaterThanOrEqual(0);
});

// The real AppContainer: a child without SystemRoot does not start there, so every check "failed".
test.skipIf(process.platform !== "win32")(
  "a real command runs on Windows, and its exit code arrives",
  async () => {
    const runner = await createSandboxRunner();
    if (!runner.isFullyActive()) return; // no helper in this checkout: nothing may run at all
    const cwd = mkdtempSync(join(tmpdir(), "nimbus-preflight-"));
    try {
      const run = (script: string) =>
        runPreflightCommand(
          { command: "cmd.exe", args: ["/c", script], cwd, timeoutSeconds: 30 },
          { ref: "HEAD", changedSurface: [] },
        );
      expect((await run("exit 0")).summary).toBe("passed");
      expect((await run("exit 3")).summary).toBe("failed (exit 3)");
    } finally {
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
    }
  },
);
