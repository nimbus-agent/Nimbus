// Phase 12 slice 3 (T1): the real `createSchedulerWithMesh` registers the Trivy syncable only with
// `[trivy] enabled = true`, a sandbox runner and a non-demo root.
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSchedulerHarness,
  type SchedulerHarness,
} from "../../../test/helpers/scheduler-mesh-harness.ts";
import type { PlatformPaths } from "../paths.ts";
import type { SandboxRunner } from "../sandbox/sandbox-runner.ts";
import { clearTrivyPreflightPause, registerTrivySyncable } from "./trivy-boot.ts";

let h: SchedulerHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const ENABLED = "[trivy]\nenabled = true\n";

describe("createSchedulerWithMesh: the Trivy syncable (T1)", () => {
  it("enabled with a sandbox runner: registered, 24 h, with a scheduler row", async () => {
    h = await buildSchedulerHarness({ toml: ENABLED, withUserMcpCanConfine: true });
    const s = h.out.syncScheduler.syncableFor("trivy");
    expect(s?.serviceId).toBe("trivy");
    expect(s?.defaultIntervalMs).toBe(24 * 60 * 60 * 1000);
    expect(h.localIndex.persistedConnectorStatuses("trivy")).toHaveLength(1);
  });

  it("not enabled (the default): nothing registers", async () => {
    h = await buildSchedulerHarness({ withUserMcpCanConfine: true });
    expect(h.out.syncScheduler.syncableFor("trivy")).toBeUndefined();
    expect(h.localIndex.persistedConnectorStatuses("trivy")).toHaveLength(0);
  });

  it("enabled = false registers nothing", async () => {
    h = await buildSchedulerHarness({
      toml: "[trivy]\nenabled = false\n",
      withUserMcpCanConfine: true,
    });
    expect(h.out.syncScheduler.syncableFor("trivy")).toBeUndefined();
  });

  it("a demo-rooted gateway registers nothing even when enabled (I41)", async () => {
    h = await buildSchedulerHarness({ demo: true, toml: ENABLED, withUserMcpCanConfine: true });
    expect(h.out.syncScheduler.syncableFor("trivy")).toBeUndefined();
  });

  it("no sandbox runner: nothing registers", async () => {
    h = await buildSchedulerHarness({ toml: ENABLED });
    expect(h.out.syncScheduler.syncableFor("trivy")).toBeUndefined();
  });

  it("the registered syncable's readiness uses the gateway cache beside the sandbox dir", async () => {
    h = await buildSchedulerHarness({
      toml: '[trivy]\nenabled = true\noffline = true\nbinary = "/definitely/not/here"\n',
      withUserMcpCanConfine: true,
    });
    const s = h.out.syncScheduler.syncableFor("trivy");
    expect(s?.preflight?.()).toContain("is not an executable file");
  });
});

describe("the scheduler pauses an unready Trivy with the reason (T9)", () => {
  it("a forced run with no binary pauses the service and names why, spawning nothing", async () => {
    h = await buildSchedulerHarness({
      toml: `[trivy]\nenabled = true\nbinary = ${JSON.stringify(join(tmpdir(), "no-such-trivy"))}\n`,
      withUserMcpCanConfine: true,
    });
    await h.out.syncScheduler.forceSync("trivy").catch(() => undefined);
    const row = h.localIndex.persistedConnectorStatuses("trivy")[0];
    expect(row?.status).toBe("paused");
    expect(row?.lastError).toContain("Trivy is not installed");
  });
});

describe("boot lifts a pause Trivy's own preflight recorded (I3)", () => {
  const NO_BIN = `[trivy]\nenabled = true\nbinary = ${JSON.stringify(join(tmpdir(), "no-such-trivy"))}\n`;
  const statusOf = (s: SchedulerHarness) => s.localIndex.persistedConnectorStatuses("trivy")[0];

  it("installed after the pause: the next registration lifts it, and the first run re-checks", async () => {
    h = await buildSchedulerHarness({ toml: NO_BIN, withUserMcpCanConfine: true });
    await h.out.syncScheduler.forceSync("trivy").catch(() => undefined);
    expect(statusOf(h)?.status).toBe("paused");
    // A restart registers again (here: the same registration on the same database).
    expect(clearTrivyPreflightPause(h.db)).toBe(true);
    expect(statusOf(h)?.status).not.toBe("paused");
    expect(statusOf(h)?.lastError).toBeNull();
    // Nothing paused any more: a second call lifts nothing.
    expect(clearTrivyPreflightPause(h.db)).toBe(false);
    // Still not installed: the next run's preflight pauses it again, with the reason.
    await h.out.syncScheduler.forceSync("trivy").catch(() => undefined);
    expect(statusOf(h)?.status).toBe("paused");
    expect(statusOf(h)?.lastError).toContain("Trivy is not installed");
  });

  it("registerTrivySyncable itself lifts it", async () => {
    h = await buildSchedulerHarness({ toml: NO_BIN, withUserMcpCanConfine: true });
    await h.out.syncScheduler.forceSync("trivy").catch(() => undefined);
    expect(statusOf(h)?.status).toBe("paused");
    registerTrivySyncable({
      syncScheduler: { register: () => undefined },
      localIndex: h.localIndex,
      paths: h.paths,
      sandboxRunner: {
        platform: "linux",
        spawn: () => {
          throw new Error("not spawned");
        },
        isFullyActive: () => true,
        degradedReason: () => null,
        canConfine: () => null,
      },
      db: h.db,
      isConnectorAllowed: () => true,
    });
    expect(statusOf(h)?.status).not.toBe("paused");
  });

  it("an owner's `connector pause` (no reason) stays paused", async () => {
    h = await buildSchedulerHarness({ toml: ENABLED, withUserMcpCanConfine: true });
    h.out.syncScheduler.pause("trivy");
    expect(clearTrivyPreflightPause(h.db)).toBe(false);
    expect(statusOf(h)?.status).toBe("paused");
  });

  it("a pause with any other reason stays, and a missing row is left alone", async () => {
    h = await buildSchedulerHarness({ toml: ENABLED, withUserMcpCanConfine: true });
    h.out.syncScheduler.pause("trivy", "preflight failed: boom");
    expect(clearTrivyPreflightPause(h.db)).toBe(false);
    expect(statusOf(h)?.status).toBe("paused");
    const bare = await buildSchedulerHarness({});
    try {
      expect(clearTrivyPreflightPause(bare.db)).toBe(false);
    } finally {
      await bare.cleanup();
    }
  });
});

describe("registerTrivySyncable", () => {
  const runner: SandboxRunner = {
    platform: "linux",
    spawn: () => {
      throw new Error("not spawned");
    },
    isFullyActive: () => true,
    degradedReason: () => null,
    canConfine: () => null,
  };

  function attempt(
    paths: PlatformPaths,
    sandboxRunner: SandboxRunner | undefined,
    db: Database,
  ): { ok: boolean; registered: string[] } {
    const registered: string[] = [];
    const runner = registerTrivySyncable({
      syncScheduler: { register: (c) => registered.push(c.serviceId) },
      localIndex: { ensureConnectorSchedulerRegistration: (id) => registered.push(`row:${id}`) },
      paths,
      sandboxRunner,
      db,
      isConnectorAllowed: () => true,
    });
    return { ok: runner !== undefined, registered };
  }

  it("with a runner but [trivy] enabled unset: false, nothing registered", async () => {
    h = await buildSchedulerHarness({});
    expect(attempt(h.paths, runner, h.db)).toEqual({ ok: false, registered: [] });
  });

  it("enabled with a runner: true, a scheduler row then the syncable", async () => {
    h = await buildSchedulerHarness({ toml: ENABLED });
    expect(attempt(h.paths, runner, h.db)).toEqual({
      ok: true,
      registered: ["row:trivy", "trivy"],
    });
  });

  it("enabled but no sandbox runner: false, nothing registered", async () => {
    h = await buildSchedulerHarness({ toml: ENABLED });
    expect(attempt(h.paths, undefined, h.db)).toEqual({ ok: false, registered: [] });
  });
});

describe("gateway shutdown stops the Trivy runner (T9)", () => {
  it("enabled: the returned trivyShutdown kills the runner, so a later scan refuses", async () => {
    h = await buildSchedulerHarness({ toml: ENABLED, withUserMcpCanConfine: true });
    const shutdown = h.out.syncShutdowns.trivy;
    expect(shutdown).toBeDefined();
    shutdown?.stop();
    const syncable = h.out.syncScheduler.syncableFor("trivy");
    expect(syncable).toBeDefined();
    expect(await shutdown?.runner.scan(h.root)).toEqual({
      ok: false,
      reason: "the gateway is stopping",
    });
  });

  it("not enabled: there is nothing to stop", async () => {
    h = await buildSchedulerHarness({ withUserMcpCanConfine: true });
    expect(h.out.syncShutdowns.trivy).toBeUndefined();
  });
});
