// The Trivy runner's child limits and leftovers (Task 3.2): the time bound, exit codes that never
// carry stderr, the seccomp reason, killAll, and the stale-run sweep. Fake sandbox, no process.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DAY,
  fakeSandbox,
  NOW,
  type SpawnCall,
  type TrivyHarness,
  trivyHarness,
  writeDb,
} from "./trivy-runner.test-helpers.ts";
import { createTrivyRunner } from "./trivy-runner.ts";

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

  test("the scan timeout defaults to [trivy] timeout_seconds plus slack", async () => {
    h.config = { ...h.config, timeoutSeconds: 45 };
    const sb = fakeSandbox((call) => call.child.finish(0));
    await createTrivyRunner(h.deps(sb)).scan(h.repo);
    expect((sb.calls[0] as SpawnCall).args.slice(-2)).toEqual(["--timeout", "45s"]);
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
    await runner.killAll();
    expect(await pending).toEqual({ ok: false, reason: "Trivy was stopped" });
    expect((sb.calls[0] as SpawnCall).child.signals).toEqual(["SIGKILL"]);
    expect(await runner.scan(h.repo)).toEqual({ ok: false, reason: "the gateway is stopping" });
    expect(sb.calls).toHaveLength(1);
  });

  test("a queued call behind killAll refuses without spawning", async () => {
    const sb = fakeSandbox((call) => {
      call.child.onKill = () => call.child.finish(null);
    });
    const runner = createTrivyRunner(h.deps(sb));
    const first = runner.scan(h.repo);
    const second = runner.updateDatabase();
    await new Promise((res) => setTimeout(res, 10));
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
