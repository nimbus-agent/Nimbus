// The Trivy runner's child limits and leftovers (Task 3.2): the time bound, exit codes that never
// carry stderr, the seccomp reason, killAll, and the stale-run sweep. Fake sandbox, no process.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { existsSync, fstatSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type ChildBounds,
  type ChildOutcome,
  collectChild,
  readTrivyReport,
} from "./trivy-child.ts";
import {
  DAY,
  downloadWrites,
  fakeSandbox,
  NOW,
  type SpawnCall,
  type TrivyHarness,
  trivyHarness,
  writeDb,
} from "./trivy-runner.test-helpers.ts";
import { createTrivyRunner, type TrivyRunnerDeps } from "./trivy-runner.ts";

let h: TrivyHarness;
beforeEach(() => {
  h = trivyHarness();
  writeDb(join(h.cacheRoot, "db"), NOW + DAY);
});
afterEach(() => h.cleanup());

describe("child limits (scan)", () => {
  test("a timeout sends SIGTERM, then SIGKILL, and is a reason; the run dir is removed", async () => {
    const sb = fakeSandbox((call) => {
      call.child.onKill = (s) => {
        if (s === "SIGKILL") call.child.finish(null);
      };
    });
    const r = await createTrivyRunner(h.deps(sb, { timeoutMs: 20, killGraceMs: 20 })).scan(h.repo);
    expect(r).toEqual({ ok: false, reason: "Trivy did not finish in time" });
    const c = sb.calls[0] as SpawnCall;
    expect(c.child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(existsSync(dirname(c.opts.cwd))).toBe(false);
  });

  test("a child that exits on SIGTERM is not sent SIGKILL", async () => {
    const sb = fakeSandbox((call) => {
      call.child.onKill = () => call.child.finish(null);
    });
    const r = await createTrivyRunner(h.deps(sb, { timeoutMs: 20, killGraceMs: 50 })).scan(h.repo);
    expect(r).toEqual({ ok: false, reason: "Trivy did not finish in time" });
    await new Promise((res) => setTimeout(res, 80));
    expect((sb.calls[0] as SpawnCall).child.signals).toEqual(["SIGTERM"]);
  });

  test("a non-zero exit is a reason that never carries stderr", async () => {
    const sb = fakeSandbox((call) =>
      call.child.finish(1, "stdout /home/me/x", "FATAL /home/me/secret"),
    );
    const r = await createTrivyRunner(h.deps(sb)).scan(h.repo);
    expect(r).toEqual({ ok: false, reason: "Trivy exited with code 1" });
  });

  test("exit 159 on Linux is the seccomp reason; elsewhere a plain exit code", async () => {
    const linux = fakeSandbox((call) => call.child.finish(159));
    expect(await createTrivyRunner(h.deps(linux)).scan(h.repo)).toEqual({
      ok: false,
      reason: "Trivy was stopped by the Linux sandbox (seccomp)",
    });
    const mac = fakeSandbox((call) => call.child.finish(159), { platform: "darwin" });
    expect(await createTrivyRunner(h.deps(mac, { platform: "darwin" })).scan(h.repo)).toEqual({
      ok: false,
      reason: "Trivy exited with code 159",
    });
  });

  test("a spawn error, or a child killed by a signal, is a reason", async () => {
    const err = fakeSandbox((call) => {
      call.child.emit("error", new Error("ENOENT"));
    });
    expect(await createTrivyRunner(h.deps(err)).scan(h.repo)).toEqual({
      ok: false,
      reason: "Trivy could not be started",
    });
    const sig = fakeSandbox((call) => call.child.finish(null));
    expect(await createTrivyRunner(h.deps(sig)).scan(h.repo)).toEqual({
      ok: false,
      reason: "Trivy was stopped",
    });
  });

  test("the scan is killed at [trivy] timeout_seconds + 15 s; the download at 30 min", async () => {
    h.config = { ...h.config, timeoutSeconds: 45 };
    writeDb(join(h.cacheRoot, "db"), NOW - DAY);
    const bounds: ChildBounds[] = [];
    const collect = (child: ChildProcess, b: ChildBounds): Promise<ChildOutcome> => {
      bounds.push(b);
      return collectChild(child, b);
    };
    const sb = fakeSandbox((call) =>
      call.args.includes("--download-db-only") ? downloadWrites()(call) : call.child.finish(0),
    );
    const runner = createTrivyRunner(h.deps(sb, { collect }));
    await runner.updateDatabase();
    await runner.scan(h.repo);
    expect((sb.calls[1] as SpawnCall).args.slice(-2)).toEqual(["--timeout", "45s"]);
    expect(bounds).toEqual([
      { timeoutMs: 30 * 60_000, killGraceMs: 3_000 },
      { timeoutMs: 45_000 + 15_000, killGraceMs: 3_000 },
    ]);
  });
});

describe("the download retry runs only after a child that exited non-zero", () => {
  const noRetry: Array<[string, (call: SpawnCall) => void, string, Partial<TrivyRunnerDeps>]> = [
    [
      "exit 159 (seccomp)",
      (c) => c.child.finish(159),
      "Trivy was stopped by the Linux sandbox (seccomp)",
      {},
    ],
    [
      "a timeout",
      (c) => {
        c.child.onKill = (sig) => {
          if (sig === "SIGKILL") c.child.finish(null);
        };
      },
      "Trivy did not finish in time",
      { timeoutMs: 20, killGraceMs: 20 },
    ],
    ["a kill", (c) => c.child.finish(null), "Trivy was stopped", {}],
    [
      "a spawn error",
      (c) => c.child.emit("error", new Error("ENOENT")),
      "Trivy could not be started",
      {},
    ],
  ];
  for (const [name, behave, reason, over] of noRetry) {
    test(`${name}: one row, one spawn`, async () => {
      writeDb(join(h.cacheRoot, "db"), NOW - DAY);
      const sb = fakeSandbox(behave);
      const r = await createTrivyRunner(h.deps(sb, over)).updateDatabase();
      expect(r).toEqual({ outcome: "failed", databaseReady: true, reason });
      expect(sb.calls).toHaveLength(1);
      expect(h.rows()).toHaveLength(1);
    });
  }
});

describe("the report read is bounded at the read, from one fd", () => {
  /** The fd's real facts (its dev and inode match the `lstat`), with `over` replacing some. */
  const facts =
    (over: { isFile?: () => boolean; nlink?: bigint; size?: bigint }) => (fd: number) => {
      const s = fstatSync(fd, { bigint: true });
      return {
        isFile: () => s.isFile(),
        nlink: s.nlink,
        size: s.size,
        dev: s.dev,
        ino: s.ino,
        ...over,
      };
    };

  test("a file holding more than its fstat said is refused as too large", () => {
    const path = join(h.root, "report.json");
    writeFileSync(path, `{"x":"${"a".repeat(100)}"}`);
    const io = { fstat: facts({ size: 10n }) };
    expect(readTrivyReport(path, 1024, io)).toEqual({
      ok: false,
      reason: "Trivy's report is too large",
    });
    expect(readTrivyReport(path, 1024)).toEqual({ ok: true, report: { x: "a".repeat(100) } });
  });

  test("the fd's own facts are checked (a non-file, a second link)", () => {
    const path = join(h.root, "report.json");
    writeFileSync(path, "{}");
    const dir = { fstat: facts({ isFile: () => false }) };
    expect(readTrivyReport(path, 64, dir).ok).toBe(false);
    const linked = { fstat: facts({ nlink: 2n }) };
    expect(readTrivyReport(path, 64, linked)).toEqual({
      ok: false,
      reason: "Trivy's report is a hard link",
    });
  });
});

describe("shutdown and leftovers", () => {
  test("killAll kills a live scan child, waits for it, and later calls refuse", async () => {
    let started: (() => void) | undefined;
    const isLive = new Promise<void>((res) => {
      started = res;
    });
    const sb = fakeSandbox((call) => {
      call.child.onKill = () => call.child.finish(null);
      started?.();
    });
    const runner = createTrivyRunner(h.deps(sb));
    const pending = runner.scan(h.repo);
    await isLive;
    expect(runner.isStopping()).toBe(false);
    const killed = runner.killAll();
    // Set at once, before the killed child is reaped: a pass reading it after its last scan knows.
    expect(runner.isStopping()).toBe(true);
    await killed;
    expect(await pending).toEqual({ ok: false, reason: "Trivy was stopped" });
    expect((sb.calls[0] as SpawnCall).child.signals).toEqual(["SIGKILL"]);
    expect(await runner.scan(h.repo)).toEqual({ ok: false, reason: "the gateway is stopping" });
    expect(sb.calls).toHaveLength(1);
  });

  test("a queued call behind killAll refuses without spawning", async () => {
    let started: (() => void) | undefined;
    const isLive = new Promise<void>((res) => {
      started = res;
    });
    const sb = fakeSandbox((call) => {
      call.child.onKill = () => call.child.finish(null);
      started?.();
    });
    const runner = createTrivyRunner(h.deps(sb));
    const first = runner.scan(h.repo);
    const second = runner.updateDatabase();
    await isLive;
    await runner.killAll();
    await first;
    expect((await second).reason).toBe("the gateway is stopping");
    expect(sb.calls).toHaveLength(1);
  });

  test("stale run dirs (> 10 min) are swept at the start of a call; fresh ones are kept", async () => {
    const stale = join(h.runRoot, "stale0000000000", "home");
    const fresh = join(h.runRoot, "fresh0000000000", "home");
    mkdirSync(stale, { recursive: true });
    mkdirSync(fresh, { recursive: true });
    const old = new Date(Date.now() - 60 * 60_000);
    utimesSync(dirname(stale), old, old);
    const sb = fakeSandbox((call) => call.child.finish(0));
    await createTrivyRunner(h.deps(sb, { now: Date.now })).scan(h.repo);
    expect(existsSync(dirname(stale))).toBe(false);
    expect(existsSync(dirname(fresh))).toBe(true);
  });
});
