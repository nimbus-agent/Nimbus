import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import os from "node:os";
import pino from "pino";
import { LocalIndex } from "../../index/local-index.ts";
import { ProviderRateLimiter } from "../../sync/rate-limiter.ts";
import { SyncScheduler } from "../../sync/scheduler.ts";
import { unboundSyncCapabilities } from "../../sync/sync-capabilities.ts";
import { RateLimitError, type SyncRuntimeContext } from "../../sync/types.ts";
import { createMemoryVault, openMemoryIndexDatabase } from "../../testing/bun-test-support.ts";
import { getConnectorHealth, transitionHealth } from "../health.ts";
import { createExtensionSyncable } from "./extension-syncable.ts";
import { deps, wire } from "./testing/extension-syncable.test-helpers.ts";

function scheduledCtx(db: Database): SyncRuntimeContext {
  return {
    ...unboundSyncCapabilities(),
    db,
    vault: createMemoryVault(),
    logger: pino({ level: "silent" }),
    rateLimiter: new ProviderRateLimiter(),
    sandboxCwd: os.tmpdir(),
    credentialFor: () => ({ credential: "personal" }),
    runTeamList: async () => [],
    depth: "full",
    extensionCredentialsFor: (id) =>
      id === "ext_x" ? { token: { env: "T", vaultKey: "ext.ext_x.token" } } : undefined,
  };
}

const openDbs: Database[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
});
function freshDb(): Database {
  const db = openMemoryIndexDatabase();
  openDbs.push(db);
  return db;
}

describe("scheduler integration", () => {
  test("a throwing preflight is a refusal: paused, no egress row, force waiter rejected", async () => {
    const db = freshDb();
    const ctx = scheduledCtx(db);
    await ctx.vault.set("ext.ext_x.token", "secret");
    const rows: unknown[] = [];
    const sched = new SyncScheduler(ctx, undefined, { appendSyncEgress: (r) => rows.push(r) });
    sched.register(
      createExtensionSyncable(
        deps({
          canConfine: () => {
            throw new Error("grant vanished");
          },
        }),
      ),
    );
    await expect(sched.forceSync("ext_x")).rejects.toThrow(/preflight failed: grant vanished/);
    await sched.stop();
    expect(rows).toHaveLength(0);
    expect(getConnectorHealth(db, "ext_x").state).toBe("paused");
    expect(getConnectorHealth(db, "ext_x").lastError).toContain("preflight failed");
  });

  test("a reason-less pause clears a stale error from the status", async () => {
    const db = freshDb();
    const ctx = scheduledCtx(db);
    const sched = new SyncScheduler(ctx);
    sched.register(createExtensionSyncable(deps()));
    transitionHealth(db, "ext_x", { type: "unauthenticated" });
    sched.pause("ext_x");
    const status = new LocalIndex(db).persistedConnectorStatuses("ext_x")[0];
    expect(status?.status).toBe("paused");
    expect(status?.lastError).toBeNull();
    await sched.stop();
  });

  test("one sync() call == one scheduler run == one sync.run row", async () => {
    const db = freshDb();
    const ctx = scheduledCtx(db);
    await ctx.vault.set("ext.ext_x.token", "secret");
    const rows: Array<{ method: string; destination: string }> = [];
    let calls = 0;
    const sched = new SyncScheduler(ctx, undefined, { appendSyncEgress: (r) => rows.push(r) });
    sched.register(
      createExtensionSyncable(
        deps({
          callSync: async () => {
            calls += 1;
            return wire([`i${calls}`], `c${calls}`, calls < 3);
          },
        }),
      ),
    );
    await sched.forceSync("ext_x");
    await sched.stop();
    expect(calls).toBe(3);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ method: "sync.run", destination: "ext_x" });
  });

  test("rate_limited -> RateLimitError -> health rate_limited", async () => {
    const db = freshDb();
    const ctx = scheduledCtx(db);
    await ctx.vault.set("ext.ext_x.token", "secret");
    const sched = new SyncScheduler(ctx);
    sched.register(
      createExtensionSyncable(
        deps({ callSync: async () => ({ status: "rate_limited", retryAfterMs: 60_000 }) }),
      ),
    );
    await sched.forceSync("ext_x").catch(() => undefined);
    await sched.stop();
    expect(getConnectorHealth(db, "ext_x").state).toBe("rate_limited");
  });

  test("a run that drops items records the count in sync_telemetry.items_dropped", async () => {
    const db = freshDb();
    const ctx = scheduledCtx(db);
    await ctx.vault.set("ext.ext_x.token", "secret");
    const bad = { type: "tweet", externalId: "z", title: "t", modifiedAt: 1, metadata: {} };
    const malformed = {
      type: "highlight",
      externalId: "",
      title: "t",
      modifiedAt: 1,
      metadata: {},
    };
    const pages = [
      { ...wire(["1"], "c1", true), items: [...wire(["1"], null, false).items, bad, malformed] },
      { ...wire(["2"], "c2", false), items: [...wire(["2"], null, false).items, bad] },
    ];
    let n = 0;
    const sched = new SyncScheduler(ctx);
    sched.register(createExtensionSyncable(deps({ callSync: async () => pages[n++] })));
    await sched.forceSync("ext_x");
    await sched.stop();
    const rows = db
      .query(
        "SELECT items_upserted, items_dropped, error_msg FROM sync_telemetry WHERE service = ?",
      )
      .all("ext_x");
    expect(rows).toEqual([{ items_upserted: 2, items_dropped: 3, error_msg: null }]);
  });

  test("rate_limited on page 3 persists page 2's cursor, stays rate_limited, and the next run resumes there", async () => {
    const db = freshDb();
    const ctx = scheduledCtx(db);
    await ctx.vault.set("ext.ext_x.token", "secret");
    const rows: unknown[] = [];
    const reqCursors: Array<string | null> = [];
    let k = 0;
    const sched = new SyncScheduler(ctx, undefined, { appendSyncEgress: (r) => rows.push(r) });
    sched.register(
      createExtensionSyncable(
        deps({
          callSync: async (req) => {
            reqCursors.push(req.cursor);
            k += 1;
            if (k === 3) return { status: "rate_limited", retryAfterMs: 60_000 };
            return wire([`p${k}`], `c${k}`, k < 5);
          },
        }),
      ),
    );
    await expect(sched.forceSync("ext_x")).rejects.toBeInstanceOf(RateLimitError);
    const cursorOf = () =>
      (
        db.query("SELECT cursor FROM scheduler_state WHERE service_id = ?").get("ext_x") as {
          cursor: string | null;
        }
      ).cursor;
    expect(cursorOf()).toBe("c2");
    expect(getConnectorHealth(db, "ext_x").state).toBe("rate_limited");
    expect(rows).toHaveLength(1);
    // A force bypasses the rate-limit gate: the retry starts from the persisted cursor.
    await sched.forceSync("ext_x");
    await sched.stop();
    expect(reqCursors).toEqual([null, "c1", "c2", "c2", "c4"]);
    expect(cursorOf()).toBe("c5");
    expect(rows).toHaveLength(2);
  });

  test("preflight refusal pauses: paused=1, status paused, reason in last_error, NO sync.run row, no spawn, next tick does not queue it", async () => {
    const db = freshDb();
    const ctx = scheduledCtx(db);
    await ctx.vault.set("ext.ext_x.token", "secret");
    const rows: unknown[] = [];
    let spawns = 0;
    const sched = new SyncScheduler(ctx, undefined, { appendSyncEgress: (r) => rows.push(r) });
    sched.register(
      createExtensionSyncable(
        deps({
          canConfine: () => "no bwrap",
          callSync: async () => {
            spawns += 1;
            return wire([], null, false);
          },
        }),
      ),
    );
    await expect(sched.forceSync("ext_x")).rejects.toThrow(
      /sandbox cannot confine this extension: no bwrap/,
    );
    const row = db
      .query("SELECT paused FROM scheduler_state WHERE service_id = ?")
      .get("ext_x") as { paused: number };
    expect(row.paused).toBe(1);
    expect(rows).toHaveLength(0);
    expect(spawns).toBe(0);
    const health = getConnectorHealth(db, "ext_x");
    expect(health.state).toBe("paused");
    expect(health.lastError).toContain("sandbox cannot confine this extension: no bwrap");
    // paused reason shows in persistedConnectorStatuses
    const status = new LocalIndex(db).persistedConnectorStatuses("ext_x")[0];
    expect(status?.status).toBe("paused");
    expect(status?.lastError).toContain("no bwrap");
    // a later tick never queues it
    db.query("UPDATE scheduler_state SET next_sync_at = 0 WHERE service_id = ?").run("ext_x");
    (sched as unknown as { tick(): void }).tick();
    await new Promise((r) => setTimeout(r, 30));
    await sched.stop();
    expect(rows).toHaveLength(0);
    expect(spawns).toBe(0);
  });
});
