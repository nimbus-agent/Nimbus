import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  fakeSandbox,
  GOOD_OUTPUT,
  type Harness,
  harness,
  PLAN,
  type SpawnCall,
} from "./iac-cost-runner.test-helpers.ts";
import { createIacCostRunner } from "./iac-cost-runner.ts";

let h: Harness;
beforeEach(() => {
  h = harness();
});
afterEach(() => h.cleanup());

describe("child limits", () => {
  test("output over the cap is a reason, and the child is killed", async () => {
    const sb = fakeSandbox((call) => {
      call.child.onKill = () => call.child.finish(null);
      call.child.stdout.write("x".repeat(64));
    });
    const r = await createIacCostRunner(h.deps(sb, { maxStdoutBytes: 32 })).run(PLAN);
    expect(r).toEqual({ kind: "unavailable", reason: "Infracost's output was too large" });
    expect((sb.calls[0] as SpawnCall).child.signals[0]).toBe("SIGKILL");
  });

  test("a timeout sends SIGTERM, then SIGKILL, and is a reason; the run dir is removed", async () => {
    const sb = fakeSandbox((call) => {
      call.child.onKill = (s) => {
        if (s === "SIGKILL") call.child.finish(null);
      };
    });
    const r = await createIacCostRunner(h.deps(sb, { timeoutMs: 20, killGraceMs: 20 })).run(PLAN);
    expect(r).toEqual({ kind: "unavailable", reason: "Infracost did not finish in time" });
    const c = sb.calls[0] as SpawnCall;
    expect(c.child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(existsSync(dirname(c.opts.cwd))).toBe(false);
  });

  test("a non-zero exit is a reason that never carries stderr", async () => {
    const sb = fakeSandbox((call) => call.child.finish(2, "", "plan path /home/me/secret"));
    const r = await createIacCostRunner(h.deps(sb)).run(PLAN);
    expect(r).toEqual({ kind: "unavailable", reason: "Infracost exited with code 2" });
  });

  test("exit 159 on Linux is the seccomp reason", async () => {
    const sb = fakeSandbox((call) => call.child.finish(159));
    const r = await createIacCostRunner(h.deps(sb)).run(PLAN);
    expect(r).toEqual({
      kind: "unavailable",
      reason: "Infracost was stopped by the Linux sandbox (seccomp)",
    });
  });

  test("a spawn error is a reason", async () => {
    const sb = fakeSandbox((call) => {
      call.child.emit("error", new Error("ENOENT"));
    });
    const r = await createIacCostRunner(h.deps(sb)).run(PLAN);
    expect(r).toEqual({ kind: "unavailable", reason: "Infracost could not be started" });
  });

  test("bad output is the parser's reason", async () => {
    const sb = fakeSandbox((call) => call.child.finish(0, "not json"));
    const r = await createIacCostRunner(h.deps(sb)).run(PLAN);
    expect(r).toEqual({ kind: "unavailable", reason: "Infracost's output could not be read" });
  });
});

describe("shutdown and leftovers", () => {
  test("killAll kills a live child, and a later run refuses", async () => {
    let live: SpawnCall | undefined;
    const sb = fakeSandbox((call) => {
      live = call;
      call.child.onKill = () => call.child.finish(null);
    });
    const runner = createIacCostRunner(h.deps(sb));
    const pending = runner.run(PLAN);
    while (live === undefined) await new Promise((r) => setTimeout(r, 2));
    const killed = runner.killAll();
    expect((live as SpawnCall).child.signals).toEqual(["SIGKILL"]);
    // CodeRabbit: shutdown waits for the run's cleanup, so its run dir is gone when killAll settles.
    await killed;
    expect(readdirSync(h.runRoot)).toEqual([]);
    expect((await pending).kind).toBe("unavailable");
    expect(await runner.run(PLAN)).toEqual({
      kind: "unavailable",
      reason: "the gateway is stopping",
    });
    expect(sb.calls).toHaveLength(1);
  });

  test("a stale sibling run dir older than 10 minutes is swept; a fresh one stays", async () => {
    const stale = join(h.runRoot, "aaaaaaaaaaaaaaaa");
    const fresh = join(h.runRoot, "bbbbbbbbbbbbbbbb");
    mkdirSync(join(stale, "home"), { recursive: true });
    mkdirSync(fresh, { recursive: true });
    const old = new Date(Date.now() - 11 * 60_000);
    utimesSync(stale, old, old);
    const sb = fakeSandbox((call) => call.child.finish(0, GOOD_OUTPUT));
    await createIacCostRunner(h.deps(sb)).run(PLAN);
    expect(readdirSync(h.runRoot)).toEqual(["bbbbbbbbbbbbbbbb"]);
  });
});
