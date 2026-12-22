import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { setExtensionEnabled, updateExtensionRowVersion } from "../automation/extension-store.ts";
import { getConnectorHealth } from "../connectors/health.ts";
import { preflightRefusal } from "../sync/scheduler.ts";
import { loadSchedulerState } from "../sync/scheduler-store.ts";
import {
  createExtensionSyncRegistrar,
  type ExtensionSyncScheduler,
  NULL_EXTENSION_SYNC_REGISTRAR,
  staleGrantPauseReason,
} from "./register-extension-sync.ts";
import {
  approve,
  CODE_ID,
  EXT_ID,
  type Harness,
  manifest,
  setupRegisterExtensionSyncTests,
} from "./testing/register-extension-sync.test-helpers.ts";

const { seed, harness } = setupRegisterExtensionSyncTests();

describe("createExtensionSyncRegistrar — registering applies the sandbox preflight before it answers", () => {
  const UNCONFINABLE = "the sandbox helper is not installed";

  /** The harness scheduler, with every `pause` / `resume` the registrar makes recorded. */
  function spied(h: Harness): {
    scheduler: ExtensionSyncScheduler;
    resumes: string[];
    pauses: Array<[string, string | undefined]>;
  } {
    const resumes: string[] = [];
    const pauses: Array<[string, string | undefined]> = [];
    return {
      resumes,
      pauses,
      scheduler: {
        register: (c) => h.sched.register(c),
        unregister: (id) => h.sched.unregister(id),
        pause: (id, reason) => {
          pauses.push([id, reason]);
          h.sched.pause(id, reason);
        },
        resume: (id) => {
          resumes.push(id);
          h.sched.resume(id);
        },
        syncableFor: (id) => h.sched.syncableFor(id),
      },
    };
  }

  /** The refusal the scheduler's due run would record for what is registered under `id`. */
  function dueRunRefusal(h: Harness, id: string): string {
    const syncable = h.sched.syncableFor(id);
    if (syncable === undefined) throw new Error(`premise: a syncable under ${id}`);
    const refusal = preflightRefusal(syncable);
    if (refusal === null) throw new Error(`premise: the preflight of ${id} refuses`);
    return refusal;
  }

  function historyReasons(db: Database, id: string): Array<string | null> {
    return (
      db
        .query("SELECT reason FROM connector_health_history WHERE connector_id = ? ORDER BY rowid")
        .all(id) as Array<{ reason: string | null }>
    ).map((r) => r.reason);
  }

  test("approve with an unconfinable sandbox pauses at refresh, before any run", async () => {
    const h = harness(seed(), { sandbox: { canConfine: () => UNCONFINABLE } });
    await h.vault.set("readwise.token", "tok");
    createExtensionSyncRegistrar(h.deps).refresh(EXT_ID);
    const health = getConnectorHealth(h.db, "readwise");
    expect(health.state).toBe("paused");
    // Byte-equal to what the scheduler records when a due run's preflight refuses.
    expect(health.lastError).toBe(dueRunRefusal(h, "readwise"));
    expect(health.lastError).toBe(
      `sandbox cannot confine this extension: ${UNCONFINABLE} — fix it (see \`nimbus doctor\`), then run \`nimbus connector resume readwise\``,
    );
    expect(loadSchedulerState(h.db, "readwise")?.paused).toBe(1);
    expect(h.meshCalls).toEqual([]);
    expect(h.egress).toEqual([]);
  });

  test("re-approving a stale grant while unconfinable pauses with the sandbox reason, never resuming", () => {
    const h = harness(seed(), { sandbox: { canConfine: () => UNCONFINABLE } });
    const spy = spied(h);
    const r = createExtensionSyncRegistrar({ ...h.deps, scheduler: spy.scheduler });
    updateExtensionRowVersion(h.db, EXT_ID, "1.1.0", "h2", "e2", 2, "d2");
    r.refresh(EXT_ID);
    expect(getConnectorHealth(h.db, "readwise").lastError).toBe(
      staleGrantPauseReason(EXT_ID, { version: "1.1.0" }, { version: "1.0.0" }),
    );
    approve(h.db, "1.1.0", "d2");
    r.refresh(EXT_ID);
    expect(spy.resumes).toEqual([]);
    const health = getConnectorHealth(h.db, "readwise");
    expect(health.state).toBe("paused");
    expect(health.lastError).toBe(dueRunRefusal(h, "readwise"));
    expect(loadSchedulerState(h.db, "readwise")?.paused).toBe(1);
  });

  test("enable after the migration's disabled pause, while unconfinable, pauses with the sandbox reason", () => {
    const h = harness(seed(), { sandbox: { canConfine: () => UNCONFINABLE } });
    const spy = spied(h);
    const r = createExtensionSyncRegistrar({ ...h.deps, scheduler: spy.scheduler });
    setExtensionEnabled(h.db, EXT_ID, false);
    h.sched.pause(
      "readwise",
      `${EXT_ID} is installed but disabled — run \`nimbus extension enable ${EXT_ID}\` to resume sync`,
    );
    setExtensionEnabled(h.db, EXT_ID, true);
    r.refresh(EXT_ID);
    expect(spy.resumes).toEqual([]);
    const health = getConnectorHealth(h.db, "readwise");
    expect(health.state).toBe("paused");
    expect(health.lastError).toBe(dueRunRefusal(h, "readwise"));
  });

  test("an owner pause keeps its reason even when unconfinable", () => {
    const h = harness(seed(), { sandbox: { canConfine: () => UNCONFINABLE } });
    const spy = spied(h);
    h.sched.pause("readwise", "paused by the owner");
    createExtensionSyncRegistrar({ ...h.deps, scheduler: spy.scheduler }).refresh(EXT_ID);
    expect(spy.pauses).toEqual([]);
    expect(spy.resumes).toEqual([]);
    const health = getConnectorHealth(h.db, "readwise");
    expect(health.state).toBe("paused");
    expect(health.lastError).toBe("paused by the owner");
  });

  test("a confinable refresh of a service that is not paused never resumes it", () => {
    const h = harness(seed());
    const spy = spied(h);
    const r = createExtensionSyncRegistrar({ ...h.deps, scheduler: spy.scheduler });
    r.refresh(EXT_ID);
    r.refresh(EXT_ID);
    expect(spy.resumes).toEqual([]);
    expect(spy.pauses).toEqual([]);
    expect(getConnectorHealth(h.db, "readwise").state).not.toBe("paused");
    expect(historyReasons(h.db, "readwise")).not.toContain("connector resumed");
  });

  test("a throwing canConfine pauses with `preflight failed: …` (fail closed)", () => {
    const h = harness(seed(), {
      sandbox: {
        canConfine: () => {
          throw new Error("probe crashed");
        },
      },
    });
    createExtensionSyncRegistrar(h.deps).refresh(EXT_ID);
    const health = getConnectorHealth(h.db, "readwise");
    expect(health.state).toBe("paused");
    expect(health.lastError).toBe("preflight failed: probe crashed");
    expect(health.lastError).toBe(dueRunRefusal(h, "readwise"));
  });

  test("boot registerAllFromDatabase pauses an unconfinable live extension", () => {
    const h = harness(seed(), { sandbox: { canConfine: () => UNCONFINABLE } });
    createExtensionSyncRegistrar(h.deps).registerAllFromDatabase();
    expect(h.sched.syncableFor("readwise")).toBeDefined();
    const health = getConnectorHealth(h.db, "readwise");
    expect(health.state).toBe("paused");
    expect(health.lastError).toBe(dueRunRefusal(h, "readwise"));
    expect(h.meshCalls).toEqual([]);
  });
});

describe("syncServiceIdFor — the id this registrar registered the extension's sync under", () => {
  test("a bound extension's sync is under its index id after approve", () => {
    const h = harness(seed());
    const r = createExtensionSyncRegistrar(h.deps);
    r.refresh(EXT_ID);
    expect(r.syncServiceIdFor(EXT_ID)).toBe("readwise");
  });

  test("an unbound extension's sync is under its own ext_ id", () => {
    const h = harness(seed({ fingerprint: null }));
    const r = createExtensionSyncRegistrar(h.deps);
    r.refresh(EXT_ID);
    expect(r.syncServiceIdFor(EXT_ID)).toBe(CODE_ID);
  });

  test("a manifest without a sync block has none", () => {
    const { sync: _unused, ...noSync } = manifest();
    const h = harness(seed(), {}, () => noSync);
    const r = createExtensionSyncRegistrar(h.deps);
    r.refresh(EXT_ID);
    expect(r.syncServiceIdFor(EXT_ID)).toBeUndefined();
  });

  test("none after unregister", () => {
    const h = harness(seed());
    const r = createExtensionSyncRegistrar(h.deps);
    r.refresh(EXT_ID);
    r.unregister(EXT_ID);
    expect(r.syncServiceIdFor(EXT_ID)).toBeUndefined();
  });

  test("none when another syncable already owns the index id", () => {
    const h = harness(seed());
    h.sched.register({
      serviceId: "readwise",
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      sync: async () => ({
        cursor: null,
        itemsUpserted: 0,
        itemsDeleted: 0,
        hasMore: false,
        durationMs: 0,
      }),
    });
    const r = createExtensionSyncRegistrar(h.deps);
    r.refresh(EXT_ID);
    expect(r.syncServiceIdFor(EXT_ID)).toBeUndefined();
  });

  test("the null registrar never has one", () => {
    expect(NULL_EXTENSION_SYNC_REGISTRAR.syncServiceIdFor(EXT_ID)).toBeUndefined();
  });
});
