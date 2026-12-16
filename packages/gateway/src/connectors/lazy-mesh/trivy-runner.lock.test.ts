// The Trivy runner's in-process lock and killAll during a download (Task 3.2). Fake sandbox.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  DAY,
  downloadWrites,
  fakeSandbox,
  NOW,
  type SpawnCall,
  scanWrites,
  type TrivyHarness,
  trivyHarness,
  writeDb,
} from "./trivy-runner.test-helpers.ts";
import { createTrivyRunner, TRIVY_NESTED_CALL_ERROR } from "./trivy-runner.ts";

let h: TrivyHarness;
beforeEach(() => {
  h = trivyHarness();
});
afterEach(() => h.cleanup());

const live = (): string => join(h.cacheRoot, "db");

describe("the lock", () => {
  test("two concurrent calls are serialized: the second child starts after the first closed", async () => {
    writeDb(live(), NOW + DAY);
    const events: string[] = [];
    const sb = fakeSandbox((call) => {
      events.push(`start${sb.calls.length}`);
      setTimeout(() => {
        events.push(`end${sb.calls.indexOf(call) + 1}`);
        scanWrites("{}")(call);
      }, 20);
    });
    const runner = createTrivyRunner(h.deps(sb));
    const [a, b] = await Promise.all([runner.scan(h.repo), runner.scan(h.repo)]);
    expect(a.ok && b.ok).toBe(true);
    expect(events).toEqual(["start1", "end1", "start2", "end2"]);
  });

  test("two concurrent updates: one download, the second finds the database fresh", async () => {
    const sb = fakeSandbox(downloadWrites());
    const runner = createTrivyRunner(h.deps(sb));
    const [a, b] = await Promise.all([runner.updateDatabase(), runner.updateDatabase()]);
    expect(a.outcome).toBe("updated");
    expect(b.outcome).toBe("not_due");
    expect(sb.calls).toHaveLength(1);
    expect(h.rows()).toHaveLength(1);
  });

  test("exclusive holds the lock across a whole pass", async () => {
    const sb = fakeSandbox((call) =>
      call.args.includes("--download-db-only") ? downloadWrites()(call) : scanWrites("{}")(call),
    );
    const runner = createTrivyRunner(h.deps(sb));
    const order: string[] = [];
    const pass = runner.exclusive(async (s) => {
      await s.updateDatabase();
      order.push("updated");
      await s.scan(h.repo);
      order.push("scanned");
    });
    const other = runner.scan(h.repo).then(() => order.push("other"));
    await Promise.all([pass, other]);
    expect(order).toEqual(["updated", "scanned", "other"]);
  });

  test("a runner call nested inside exclusive fails fast instead of deadlocking", async () => {
    writeDb(live(), NOW + DAY);
    const runner = createTrivyRunner(h.deps(fakeSandbox(scanWrites("{}"))));
    await expect(runner.exclusive(() => runner.scan(h.repo))).rejects.toThrow(
      TRIVY_NESTED_CALL_ERROR,
    );
    await expect(runner.exclusive(() => runner.updateDatabase())).rejects.toThrow(
      TRIVY_NESTED_CALL_ERROR,
    );
    await expect(runner.exclusive(() => runner.exclusive(async () => 1))).rejects.toThrow(
      TRIVY_NESTED_CALL_ERROR,
    );
    // The lock is free again, and a caller outside any pass is never mistaken for a nested one.
    const [a, b] = await Promise.all([
      runner.scan(h.repo),
      runner.exclusive((s) => s.scan(h.repo)),
    ]);
    expect(a.ok && b.ok).toBe(true);
    await runner.killAll();
  });

  test("a throwing pass releases the lock", async () => {
    writeDb(live(), NOW + DAY);
    const runner = createTrivyRunner(h.deps(fakeSandbox(scanWrites("{}"))));
    await expect(runner.exclusive(() => Promise.reject(new Error("x")))).rejects.toThrow("x");
    expect((await runner.scan(h.repo)).ok).toBe(true);
  });
});

describe("killAll during a download", () => {
  test("the first child is killed; the retry writes no row and is not spawned", async () => {
    let runner: ReturnType<typeof createTrivyRunner> | undefined;
    let killed: Promise<void> | undefined;
    const sb = fakeSandbox((call) => {
      call.child.onKill = () => call.child.finish(null);
      killed = runner?.killAll();
    });
    runner = createTrivyRunner(h.deps(sb));
    const r = await runner.updateDatabase();
    await killed;
    expect(r).toEqual({ outcome: "failed", databaseReady: false, reason: "Trivy was stopped" });
    expect(sb.calls).toHaveLength(1);
    expect((sb.calls[0] as SpawnCall).child.signals).toEqual(["SIGKILL"]);
    expect(h.rows()).toHaveLength(1);
    expect(await runner.updateDatabase()).toEqual({
      outcome: "failed",
      databaseReady: false,
      reason: "the gateway is stopping",
    });
    expect(await runner.scan(h.repo)).toEqual({ ok: false, reason: "the gateway is stopping" });
  });
});
