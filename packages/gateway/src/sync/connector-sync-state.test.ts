/**
 * `sync_state.last_sync_at` write-through, the boot backfill, the sticky-error reconcile and the
 * shared "connected" predicate. Every fixture is driven by the REAL `SyncScheduler` and the REAL
 * `transitionHealth`: a hand-written `INSERT INTO sync_state` is exactly what hid these bugs, since
 * no production path ever wrote that column.
 */
import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import os from "node:os";
import pino from "pino";
import { getConnectorHealth, transitionHealth } from "../connectors/health.ts";
import { connectedSyncTime, isConnectorConnected } from "../db/connector-connected.ts";
import { createMemoryVault, openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import {
  backfillSyncStateLastSyncAt,
  reconcileConnectorSyncState,
  reconcileStickyConnectorErrors,
} from "./connector-sync-state.ts";
import { ProviderRateLimiter } from "./rate-limiter.ts";
import { SyncScheduler } from "./scheduler.ts";
import { unboundSyncCapabilities } from "./sync-capabilities.ts";
import type { Syncable, SyncResult, SyncRuntimeContext } from "./types.ts";

const OK: SyncResult = {
  cursor: null,
  itemsUpserted: 0,
  itemsDeleted: 0,
  hasMore: false,
  durationMs: 0,
};
const online = async (): Promise<boolean> => true;

function ctxFor(db: Database): SyncRuntimeContext {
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
  };
}

function syncable(serviceId: string): Syncable {
  return {
    serviceId,
    defaultIntervalMs: 60_000,
    initialSyncDepthDays: 30,
    sync: async () => OK,
  };
}

type SyncRow = { last_sync_at: number | null; configured: number; health_state: string };
const syncRow = (db: Database, id: string): SyncRow | null =>
  db
    .query("SELECT last_sync_at, configured, health_state FROM sync_state WHERE connector_id = ?")
    .get(id) as SyncRow | null;

type SchedRow = {
  status: string;
  consecutive_failures: number;
  error_msg: string | null;
  next_sync_at: number | null;
  last_sync_at: number | null;
};
const schedRow = (db: Database, id: string): SchedRow =>
  db
    .query(
      `SELECT status, consecutive_failures, error_msg, next_sync_at, last_sync_at
       FROM scheduler_state WHERE service_id = ?`,
    )
    .get(id) as SchedRow;

describe("scheduler success writes sync_state.last_sync_at", () => {
  test("a configured connector's real run stamps it, equal to the scheduler's own time", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = ctxFor(db);
    await ctx.vault.set("jira.api_token", "t");
    const sched = new SyncScheduler(ctx, {}, { isOnline: online });
    sched.register(syncable("jira"));
    await sched.forceSync("jira");
    await sched.stop();
    const row = syncRow(db, "jira");
    expect(row?.configured).toBe(1);
    expect(row?.last_sync_at).not.toBeNull();
    expect(row?.last_sync_at).toBe(schedRow(db, "jira").last_sync_at);
    expect(connectedSyncTime(db, "jira").connected).toBe(true);
    expect(getConnectorHealth(db, "jira").lastSuccessfulSync).toBeInstanceOf(Date);
    db.close();
  });

  test("an unconfigured connector's no-op run is NOT connected and NOT fresh", async () => {
    const db = openMemoryIndexDatabase();
    const sched = new SyncScheduler(ctxFor(db), {}, { isOnline: online });
    sched.register(syncable("jenkins"));
    await sched.forceSync("jenkins");
    await sched.stop();
    // Nothing was synced, so the scheduler stamps no sync time either ...
    expect(schedRow(db, "jenkins").last_sync_at).toBeNull();
    // ... and the row says configured = 0, has no sync time, and is not connected.
    expect(syncRow(db, "jenkins")).toMatchObject({ configured: 0, last_sync_at: null });
    expect(isConnectorConnected(db, "jenkins")).toBe(false);
    expect(connectedSyncTime(db, "jenkins")).toEqual({ connected: false, lastSyncMs: null });
    db.close();
  });

  test("a stale stamp is cleared once the connector is found unconfigured", async () => {
    const db = openMemoryIndexDatabase();
    const sched = new SyncScheduler(ctxFor(db), {}, { isOnline: online });
    sched.register(syncable("jenkins"));
    transitionHealth(db, "jenkins", { type: "sync_success" });
    db.run("UPDATE sync_state SET last_sync_at = 123 WHERE connector_id = 'jenkins'");
    await sched.forceSync("jenkins");
    await sched.stop();
    expect(syncRow(db, "jenkins")?.last_sync_at).toBeNull();
    db.close();
  });
});

describe("connected predicate", () => {
  test("a configured connector that is erroring is connected but failing", () => {
    const db = openMemoryIndexDatabase();
    transitionHealth(db, "slack", { type: "persistent_error", error: "boom" });
    expect(getConnectorHealth(db, "slack").state).toBe("error");
    expect(isConnectorConnected(db, "slack")).toBe(true);
    db.close();
  });

  test("no row and configured = 0 are both not connected", () => {
    const db = openMemoryIndexDatabase();
    transitionHealth(db, "pagerduty", { type: "not_configured" });
    expect(isConnectorConnected(db, "pagerduty")).toBe(false);
    expect(isConnectorConnected(db, "never-seen")).toBe(false);
    db.close();
  });
});

describe("boot backfill", () => {
  test("copies scheduler_state times into configured rows with none, and only those", () => {
    const db = openMemoryIndexDatabase();
    const sched = new SyncScheduler(ctxFor(db), {});
    for (const id of ["github", "slack", "pagerduty", "linear"]) sched.register(syncable(id));
    transitionHealth(db, "github", { type: "sync_success" });
    transitionHealth(db, "slack", { type: "sync_success" });
    transitionHealth(db, "pagerduty", { type: "not_configured" });
    // linear: a configured row whose scheduler has never succeeded.
    transitionHealth(db, "linear", { type: "sync_success" });
    db.run("UPDATE scheduler_state SET last_sync_at = 1000 WHERE service_id = 'github'");
    db.run("UPDATE scheduler_state SET last_sync_at = 2000 WHERE service_id = 'slack'");
    db.run("UPDATE scheduler_state SET last_sync_at = 3000 WHERE service_id = 'pagerduty'");
    db.run("UPDATE sync_state SET last_sync_at = 9999 WHERE connector_id = 'slack'");

    expect(backfillSyncStateLastSyncAt(db)).toBe(1);
    expect(syncRow(db, "github")?.last_sync_at).toBe(1000);
    expect(syncRow(db, "slack")?.last_sync_at).toBe(9999); // never overwritten
    expect(syncRow(db, "pagerduty")?.last_sync_at).toBeNull(); // unconfigured never counts
    expect(syncRow(db, "linear")?.last_sync_at).toBeNull();
    expect(backfillSyncStateLastSyncAt(db)).toBe(0); // idempotent
    db.close();
  });
});

describe("sticky error reconcile", () => {
  function stickyError(db: Database, id: string): void {
    new SyncScheduler(ctxFor(db), {}).register(syncable(id));
    // The v7 upgrade shape: V56 backfilled configured = 1, the scheduler gave up after 5 failures.
    transitionHealth(db, id, { type: "persistent_error", error: "no server spawned" });
    db.run(
      `UPDATE scheduler_state SET status = 'error', consecutive_failures = 5, error_msg = 'x',
         next_sync_at = NULL WHERE service_id = ?`,
      [id],
    );
  }

  test("an unconfigured error row becomes not_configured and its scheduler state is reset", async () => {
    const db = openMemoryIndexDatabase();
    stickyError(db, "snowflake");
    const now = 1_700_000_000_000;
    const done = await reconcileStickyConnectorErrors(db, ["snowflake"], async () => false, now);
    expect(done).toEqual(["snowflake"]);
    expect(getConnectorHealth(db, "snowflake").state).toBe("not_configured");
    expect(syncRow(db, "snowflake")?.health_state).toBe("healthy");
    expect(schedRow(db, "snowflake")).toMatchObject({
      status: "ok",
      consecutive_failures: 0,
      error_msg: null,
      next_sync_at: now + 60_000,
    });
    expect(isConnectorConnected(db, "snowflake")).toBe(false);
    db.close();
  });

  test("a reclassified row keeps no sync time, in either table", async () => {
    // The error path keeps the time of an earlier success, and an older version stamped a time for
    // each skipped run. `connector list` showed it as the last sync of a connector with no
    // credential until the scheduler's next look cleared it.
    const db = openMemoryIndexDatabase();
    stickyError(db, "snowflake");
    db.run("UPDATE scheduler_state SET last_sync_at = 1234 WHERE service_id = 'snowflake'");
    db.run("UPDATE sync_state SET last_sync_at = 1234 WHERE connector_id = 'snowflake'");
    await reconcileStickyConnectorErrors(db, ["snowflake"], async () => false);
    expect(schedRow(db, "snowflake").last_sync_at).toBeNull();
    expect(syncRow(db, "snowflake")?.last_sync_at).toBeNull();
    db.close();
  });

  test("a configured error row keeps its sync time", async () => {
    const db = openMemoryIndexDatabase();
    stickyError(db, "gmail");
    db.run("UPDATE scheduler_state SET last_sync_at = 1234 WHERE service_id = 'gmail'");
    await reconcileStickyConnectorErrors(db, ["gmail"], async () => true);
    expect(schedRow(db, "gmail").last_sync_at).toBe(1234);
    db.close();
  });

  test("a configured error row (expired credentials) is left exactly as it was", async () => {
    const db = openMemoryIndexDatabase();
    stickyError(db, "gmail");
    const done = await reconcileStickyConnectorErrors(db, ["gmail"], async () => true);
    expect(done).toEqual([]);
    expect(getConnectorHealth(db, "gmail").state).toBe("error");
    expect(schedRow(db, "gmail")).toMatchObject({ status: "error", consecutive_failures: 5 });
    db.close();
  });

  test("a non-error row is not probed at all", async () => {
    const db = openMemoryIndexDatabase();
    new SyncScheduler(ctxFor(db), {}).register(syncable("slack"));
    const probed: string[] = [];
    await reconcileStickyConnectorErrors(db, ["slack"], async (id) => {
      probed.push(id);
      return false;
    });
    expect(probed).toEqual([]);
    db.close();
  });

  test("the boot entry point uses the real Vault probe: unconfigured fixed, configured kept", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = ctxFor(db);
    await ctx.vault.set("jira.api_token", "t");
    stickyError(db, "jenkins"); // no credential in the vault
    stickyError(db, "jira"); // credential present: a genuine failure
    await reconcileConnectorSyncState(db, ["jenkins", "jira"], ctx);
    expect(getConnectorHealth(db, "jenkins").state).toBe("not_configured");
    expect(getConnectorHealth(db, "jira").state).toBe("error");
    expect(schedRow(db, "jira").status).toBe("error");
    db.close();
  });

  test("scheduler start() runs the reconcile for its registered connectors", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = ctxFor(db);
    stickyError(db, "jenkins");
    const sched = new SyncScheduler(ctx, {}, { isOnline: online });
    sched.register(syncable("jenkins"));
    sched.start();
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && getConnectorHealth(db, "jenkins").state === "error") {
      await new Promise((r) => setTimeout(r, 10));
    }
    await sched.stop();
    expect(getConnectorHealth(db, "jenkins").state).toBe("not_configured");
    db.close();
  });
});
