import { describe, expect, test } from "bun:test";
import os from "node:os";
import { join } from "node:path";
import pino from "pino";
import { listExtensions } from "../../automation/extension-store.ts";
import { createExtensionCredentialsResolver } from "../../connectors/extension-sync/extension-identity.ts";
import { getConnectorHealth } from "../../connectors/health.ts";
import { createExtensionSyncRegistrar } from "../../platform/register-extension-sync.ts";
import { ProviderRateLimiter } from "../../sync/rate-limiter.ts";
import { SyncScheduler } from "../../sync/scheduler.ts";
import { loadSchedulerState } from "../../sync/scheduler-store.ts";
import { unboundSyncCapabilities } from "../../sync/sync-capabilities.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { getRunGrant } from "../run-grant-store.ts";
import type { MigrationConsentPayload } from "./migration-engine.ts";
import { getMigration, listMigrations } from "./migration-store.ts";
import {
  consentThat,
  LEGACY,
  LEGACY_KEY,
  reachRunner,
  setupMigrationEngineTests,
  throwNonError,
} from "./testing/migration-engine.test-helpers.ts";

const scene = setupMigrationEngineTests();
const { extraCleanups, engine, onlyRow } = scene;

describe("Task 5.4: a sandbox that cannot confine keeps sync paused after accept (spec § 7.2 step 4a)", () => {
  test("the prompt says so, and the scheduler's preflight re-pauses with the fix named", async () => {
    const REASON = "the sandbox helper is not installed";
    const egress: Array<{ destination: string; method: string }> = [];
    const sched = new SyncScheduler(
      {
        ...unboundSyncCapabilities(),
        db: scene.db,
        vault: scene.vault,
        logger: pino({ level: "silent" }),
        rateLimiter: new ProviderRateLimiter(),
        sandboxCwd: os.tmpdir(),
        credentialFor: () => ({ credential: "personal" }),
        runTeamList: async () => [],
        depth: "full",
        extensionCredentialsFor: createExtensionCredentialsResolver(scene.db, [scene.entry]),
      },
      undefined,
      { appendSyncEgress: (r) => egress.push(r) },
    );
    extraCleanups.push(() => sched.stop());
    const meshCalls: string[] = [];
    // The forced-canConfine seam PR 3's registrar tests use: the registrar's own `sandbox`.
    const registrar = createExtensionSyncRegistrar({
      db: scene.db,
      vault: scene.vault,
      scheduler: sched,
      mesh: {
        callExtensionSyncTool: async (id) => {
          meshCalls.push(id);
          return { status: "ok", items: [], cursor: null, hasMore: false };
        },
      },
      sandbox: reachRunner(() => REASON),
      runtimeReadPaths: () => [join(scene.tmp, "bun-bin")],
      table: [scene.entry],
    });
    const seen: MigrationConsentPayload[] = [];
    const e = engine({
      extensionSync: registrar,
      scheduler: sched,
      sandbox: reachRunner(() => REASON),
    });
    await e.evaluate();
    const row = await e.accept(onlyRow().id, consentThat(true, seen));
    expect(row.state).toBe("approved");
    expect(seen[0]?.sandbox).toBe(`sync will stay paused until the sandbox is fixed: ${REASON}`);

    // Accept itself records the pause BEFORE it answers, so `migrate accept`'s own
    // `connector.listStatus` read already sees it (never "carried over").
    expect(scene.resumed).toEqual([]);
    expect(loadSchedulerState(scene.db, LEGACY)?.paused).toBe(1);
    const atAccept = getConnectorHealth(scene.db, LEGACY);
    expect(atAccept.state).toBe("paused");
    expect(atAccept.lastError).toContain(`sandbox cannot confine this extension: ${REASON}`);
    expect(atAccept.lastError).toContain(`nimbus connector resume ${LEGACY}`);

    // `connector resume` before the sandbox is fixed: the first run's preflight pauses it again,
    // before any spawn, and records byte-for-byte the reason accept recorded.
    sched.resume(LEGACY);
    expect(getConnectorHealth(scene.db, LEGACY).state).not.toBe("paused");
    await sched.forceSync(LEGACY).catch(() => undefined);
    expect(meshCalls).toEqual([]);
    expect(egress).toEqual([]);
    expect(loadSchedulerState(scene.db, LEGACY)?.paused).toBe(1);
    const health = getConnectorHealth(scene.db, LEGACY);
    expect(health.state).toBe("paused");
    expect(health.lastError).toContain(`sandbox cannot confine this extension: ${REASON}`);
    expect(health.lastError).toContain(`nimbus connector resume ${LEGACY}`);
    expect(health.lastError).toBe(atAccept.lastError);
  });

  test("accept resumes when the registered syncable's preflight passes", async () => {
    let preflights = 0;
    scene.preflightAnswer = () => {
      preflights += 1;
      return null;
    };
    const e = engine();
    await e.evaluate();
    const row = await e.accept(onlyRow().id, consentThat(true, []));
    expect(row.state).toBe("approved");
    expect(preflights).toBe(1);
    expect(scene.resumed).toEqual([LEGACY]);
    expect(scene.pausedCalls).toEqual([]);
    expect(loadSchedulerState(scene.db, LEGACY)?.paused).toBe(0);
  });

  test("accept pauses with the preflight's reason, verbatim, instead of resuming", async () => {
    const REASON = `sandbox cannot confine this extension: no helper — fix it (see \`nimbus doctor\`), then run \`nimbus connector resume ${LEGACY}\``;
    scene.preflightAnswer = () => REASON;
    const e = engine();
    await e.evaluate();
    const row = await e.accept(onlyRow().id, consentThat(true, []));
    expect(row.state).toBe("approved");
    expect(scene.resumed).toEqual([]);
    expect(scene.pausedCalls).toEqual([[LEGACY, REASON]]);
    expect(loadSchedulerState(scene.db, LEGACY)?.paused).toBe(1);
    expect(getConnectorHealth(scene.db, LEGACY).lastError).toBe(REASON);
  });

  test("a preflight that throws pauses (fail closed)", async () => {
    scene.preflightAnswer = () => {
      throw new Error("grant vanished");
    };
    const e = engine();
    await e.evaluate();
    const row = await e.accept(onlyRow().id, consentThat(true, []));
    expect(row.state).toBe("approved");
    expect(scene.resumed).toEqual([]);
    // The scheduler's own wording for a throwing preflight (`sync/scheduler.ts` runJob).
    expect(scene.pausedCalls).toEqual([[LEGACY, "preflight failed: grant vanished"]]);
    expect(getConnectorHealth(scene.db, LEGACY).state).toBe("paused");
    expect(getConnectorHealth(scene.db, LEGACY).lastError).toBe("preflight failed: grant vanished");
  });

  test("a throwing preflight: accept records exactly what the real scheduler's refusal records", async () => {
    const sched = new SyncScheduler(
      {
        ...unboundSyncCapabilities(),
        db: scene.db,
        vault: scene.vault,
        logger: pino({ level: "silent" }),
        rateLimiter: new ProviderRateLimiter(),
        sandboxCwd: os.tmpdir(),
        credentialFor: () => ({ credential: "personal" }),
        runTeamList: async () => [],
        depth: "full",
        extensionCredentialsFor: createExtensionCredentialsResolver(scene.db, [scene.entry]),
      },
      undefined,
      { appendSyncEgress: () => undefined },
    );
    extraCleanups.push(() => sched.stop());
    let syncs = 0;
    const e = engine({
      scheduler: sched,
      extensionSync: {
        refresh: (id) => {
          scene.refreshed.push(id);
          sched.unregister(LEGACY);
          if (
            !listExtensions(scene.db).some((r) => r.id === id) ||
            getRunGrant(scene.db, id) === null
          )
            return;
          sched.register({
            serviceId: LEGACY,
            defaultIntervalMs: 600_000,
            initialSyncDepthDays: 30,
            preflight: () => {
              throw new Error("grant vanished");
            },
            sync: async () => {
              syncs += 1;
              throw new Error("premise: a refused run never syncs");
            },
          });
        },
      },
    });
    await e.evaluate();
    await e.accept(onlyRow().id, consentThat(true, []));
    const atAccept = getConnectorHealth(scene.db, LEGACY);
    expect(atAccept.state).toBe("paused");
    expect(atAccept.lastError).toBe("preflight failed: grant vanished");
    sched.resume(LEGACY);
    await sched.forceSync(LEGACY).catch(() => undefined);
    expect(syncs).toBe(0);
    expect(getConnectorHealth(scene.db, LEGACY).state).toBe("paused");
    expect(getConnectorHealth(scene.db, LEGACY).lastError).toBe(atAccept.lastError);
  });
});

describe("branch coverage: concurrency and failures inside evaluate", () => {
  test("evaluate leaves a legacy service alone while its accept is in flight", async () => {
    const e = engine();
    await e.evaluate();
    const row = onlyRow();
    let release: (v: boolean) => void = () => {};
    let prompted: () => void = () => {};
    const asked = new Promise<void>((r) => (prompted = r));
    const accepting = e.accept(row.id, () => {
      prompted();
      return new Promise<boolean>((r) => (release = r));
    });
    const n = scene.fetches.length;
    // Before the prompt (the accept is reading the Vault, C11) and while it is open.
    await e.evaluate();
    expect(scene.fetches).toHaveLength(n);
    await asked;
    await e.evaluate();
    expect(scene.fetches).toHaveLength(n);
    expect(getMigration(scene.db, row.id)?.state).toBe("awaiting_approval");
    release(true);
    expect((await accepting).state).toBe("approved");
  });

  test("an accept that starts during evaluate's Vault read wins: evaluate then prepares nothing", async () => {
    await engine().evaluate();
    const row = onlyRow();
    let open: () => void = () => {};
    let held = false;
    const slow: NimbusVault = {
      ...scene.vault,
      get: async (key) => {
        // Only evaluate's read of the legacy credential is held; accept's publisher-key read (C11)
        // goes through.
        if (held && key === LEGACY_KEY) await new Promise<void>((r) => (open = r));
        return scene.vault.get(key);
      },
    };
    const e = engine({ vault: slow });
    held = true;
    const evaluating = e.evaluate();
    let release: (v: boolean) => void = () => {};
    let prompted: () => void = () => {};
    const asked = new Promise<void>((r) => (prompted = r));
    const accepting = e.accept(row.id, () => {
      prompted();
      return new Promise<boolean>((r) => (release = r));
    });
    const n = scene.fetches.length;
    open();
    await evaluating;
    expect(scene.fetches).toHaveLength(n);
    held = false;
    await asked;
    release(true);
    expect((await accepting).state).toBe("approved");
  });

  test("a failure while evaluating one entry is logged and does not reject", async () => {
    for (const thrower of [
      () => {
        throw new Error("vault locked");
      },
      throwNonError,
    ]) {
      scene.logs.length = 0;
      const broken: NimbusVault = { ...scene.vault, get: async () => thrower() };
      await engine({ vault: broken }).evaluate();
      expect(JSON.stringify(scene.logs)).toContain("connector migration evaluation failed");
    }
    expect(listMigrations(scene.db)).toEqual([]);
  });

  test("retry waits for an evaluation in flight, and concurrent retries share one run", async () => {
    const e = engine();
    const evaluating = e.evaluate();
    const retries = [e.retry(), e.retry()];
    await Promise.all([evaluating, ...retries]);
    expect(onlyRow().state).toBe("awaiting_approval");
    expect(scene.fetches).toHaveLength(3);
  });
});
