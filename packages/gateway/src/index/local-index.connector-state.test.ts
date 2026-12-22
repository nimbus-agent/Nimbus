import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import os from "node:os";
import pino from "pino";
import { getConnectorHealthHistory, transitionHealth } from "../connectors/health.ts";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import { SyncScheduler } from "../sync/scheduler.ts";
import { unboundSyncCapabilities } from "../sync/sync-capabilities.ts";
import { createMemoryVault } from "../testing/bun-test-support.ts";
import { LocalIndex } from "./local-index.ts";
import { runIndexedSchemaMigrations } from "./migrations/runner.ts";
import { makeIndex } from "./testing/local-index.test-helpers.ts";

// ---------------------------------------------------------------------------
// rowToPersistedSyncStatus branches (via persistedConnectorStatuses)
// ---------------------------------------------------------------------------

describe("LocalIndex.persistedConnectorStatuses status branches", () => {
  function insertSchedulerRow(
    db: Database,
    params: {
      serviceId: string;
      paused?: number;
      status?: string;
      errorMsg?: string | null;
    },
  ): void {
    db.run(
      `INSERT INTO scheduler_state
         (service_id, cursor, interval_ms, last_sync_at, next_sync_at, status, error_msg, consecutive_failures, paused)
       VALUES (?, NULL, 60000, NULL, NULL, ?, ?, 0, ?)`,
      [params.serviceId, params.status ?? "ok", params.errorMsg ?? null, params.paused ?? 0],
    );
  }

  test("paused=1 → status 'paused', enabled=false", () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const idx = new LocalIndex(db);
    insertSchedulerRow(db, { serviceId: "svc-paused", paused: 1, status: "ok" });
    const statuses = idx.persistedConnectorStatuses("svc-paused");
    expect(statuses[0]?.status).toBe("paused");
    expect(statuses[0]?.enabled).toBe(false);
  });

  test("status='error' → status 'error'", () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const idx = new LocalIndex(db);
    insertSchedulerRow(db, {
      serviceId: "svc-error",
      paused: 0,
      status: "error",
      errorMsg: "timeout",
    });
    const statuses = idx.persistedConnectorStatuses("svc-error");
    expect(statuses[0]?.status).toBe("error");
    expect(statuses[0]?.lastError).toBe("timeout");
  });

  test("status='backoff' → status 'backoff'", () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const idx = new LocalIndex(db);
    insertSchedulerRow(db, { serviceId: "svc-backoff", paused: 0, status: "backoff" });
    const statuses = idx.persistedConnectorStatuses("svc-backoff");
    expect(statuses[0]?.status).toBe("backoff");
  });

  test("no serviceIdFilter → returns all connector statuses", () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const idx = new LocalIndex(db);
    insertSchedulerRow(db, { serviceId: "svc-a" });
    insertSchedulerRow(db, { serviceId: "svc-b" });
    const statuses = idx.persistedConnectorStatuses();
    expect(statuses).toHaveLength(2);
  });

  test("serviceIdFilter='' → returns all connector statuses", () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const idx = new LocalIndex(db);
    insertSchedulerRow(db, { serviceId: "svc-c" });
    const statuses = idx.persistedConnectorStatuses("");
    expect(statuses).toHaveLength(1);
  });

  test("serviceIdFilter with unknown connector → returns []", () => {
    const idx = makeIndex();
    expect(idx.persistedConnectorStatuses("nonexistent")).toEqual([]);
  });

  test("healthRetryAfterMs is null when no retryAfter", () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const idx = new LocalIndex(db);
    insertSchedulerRow(db, { serviceId: "svc-healthy" });
    const statuses = idx.persistedConnectorStatuses("svc-healthy");
    expect(statuses[0]?.healthRetryAfterMs).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// ensureGithubActionsSchedulerCompanionIfNeeded
// ---------------------------------------------------------------------------

describe("LocalIndex.ensureGithubActionsSchedulerCompanionIfNeeded", () => {
  test("no-op when githubPatPresent=false", () => {
    const idx = makeIndex();
    idx.ensureGithubActionsSchedulerCompanionIfNeeded({
      githubPatPresent: false,
      now: Date.now(),
      intervalMs: 60000,
    });
    expect(idx.persistedConnectorStatuses("github_actions")).toEqual([]);
  });

  test("no-op when github connector is not registered", () => {
    const idx = makeIndex();
    idx.ensureGithubActionsSchedulerCompanionIfNeeded({
      githubPatPresent: true,
      now: Date.now(),
      intervalMs: 60000,
    });
    expect(idx.persistedConnectorStatuses("github_actions")).toEqual([]);
  });

  test("no-op when github_actions already registered", () => {
    const idx = makeIndex();
    const now = Date.now();
    idx.ensureConnectorSchedulerRegistration("github", 60000, now);
    idx.ensureConnectorSchedulerRegistration("github_actions", 60000, now);
    idx.ensureGithubActionsSchedulerCompanionIfNeeded({
      githubPatPresent: true,
      now,
      intervalMs: 60000,
    });
    const statuses = idx.persistedConnectorStatuses("github_actions");
    expect(statuses).toHaveLength(1); // still only 1
  });

  test("registers github_actions when github is present and actions not yet registered", () => {
    const idx = makeIndex();
    const now = Date.now();
    idx.ensureConnectorSchedulerRegistration("github", 60000, now);
    idx.ensureGithubActionsSchedulerCompanionIfNeeded({
      githubPatPresent: true,
      now,
      intervalMs: 60000,
    });
    const statuses = idx.persistedConnectorStatuses("github_actions");
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.serviceId).toBe("github_actions");
  });
});

// ---------------------------------------------------------------------------
// ensureCircleciSchedulerCompanionIfNeeded
// ---------------------------------------------------------------------------

describe("LocalIndex.ensureCircleciSchedulerCompanionIfNeeded", () => {
  test("no-op when circleciTokenPresent=false", () => {
    const idx = makeIndex();
    idx.ensureCircleciSchedulerCompanionIfNeeded({
      circleciTokenPresent: false,
      now: Date.now(),
      intervalMs: 60000,
    });
    expect(idx.persistedConnectorStatuses("circleci")).toEqual([]);
  });

  test("no-op when github connector is not registered", () => {
    const idx = makeIndex();
    idx.ensureCircleciSchedulerCompanionIfNeeded({
      circleciTokenPresent: true,
      now: Date.now(),
      intervalMs: 60000,
    });
    expect(idx.persistedConnectorStatuses("circleci")).toEqual([]);
  });

  test("no-op when circleci is already registered", () => {
    const idx = makeIndex();
    const now = Date.now();
    idx.ensureConnectorSchedulerRegistration("github", 60000, now);
    idx.ensureConnectorSchedulerRegistration("circleci", 60000, now);
    idx.ensureCircleciSchedulerCompanionIfNeeded({
      circleciTokenPresent: true,
      now,
      intervalMs: 60000,
    });
    const statuses = idx.persistedConnectorStatuses("circleci");
    expect(statuses).toHaveLength(1);
  });

  test("registers circleci when github present and circleci not yet registered", () => {
    const idx = makeIndex();
    const now = Date.now();
    idx.ensureConnectorSchedulerRegistration("github", 60000, now);
    idx.ensureCircleciSchedulerCompanionIfNeeded({
      circleciTokenPresent: true,
      now,
      intervalMs: 60000,
    });
    const statuses = idx.persistedConnectorStatuses("circleci");
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.serviceId).toBe("circleci");
  });
});

// ---------------------------------------------------------------------------
// pause/resume/clear cursor / setInterval
// ---------------------------------------------------------------------------

describe("LocalIndex pause / resume / setInterval / clearCursor", () => {
  function setup(): { idx: LocalIndex; now: number } {
    const idx = makeIndex();
    const now = Date.now();
    idx.ensureConnectorSchedulerRegistration("github", 60000, now);
    return { idx, now };
  }

  test("pauseConnectorSync sets status to paused", () => {
    const { idx } = setup();
    idx.pauseConnectorSync("github");
    expect(idx.persistedConnectorStatuses("github")[0]?.status).toBe("paused");
  });

  test("pauseConnectorSync throws for unknown service", () => {
    const { idx } = setup();
    expect(() => idx.pauseConnectorSync("unknown")).toThrow(/Unknown connector/);
  });

  test("resumeConnectorSync re-enables after pause", () => {
    const { idx } = setup();
    idx.pauseConnectorSync("github");
    idx.resumeConnectorSync("github");
    expect(idx.persistedConnectorStatuses("github")[0]?.status).toBe("ok");
  });

  function seedStaleErrors(idx: LocalIndex, db: Database): void {
    transitionHealth(db, "github", { type: "persistent_error", error: "stale health error" });
    db.run(`UPDATE scheduler_state SET error_msg = ? WHERE service_id = ?`, [
      "scheduler error",
      "github",
    ]);
    expect(idx.persistedConnectorStatuses("github")[0]?.lastError).toBe("scheduler error");
  }

  function setupWithDb(): { idx: LocalIndex; db: Database } {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const idx = new LocalIndex(db);
    idx.ensureConnectorSchedulerRegistration("github", 60000, Date.now());
    return { idx, db };
  }

  test("pauseConnectorSync records the paused health transition", () => {
    const { idx, db } = setupWithDb();
    idx.pauseConnectorSync("github");
    expect(idx.persistedConnectorStatuses("github")[0]?.healthState).toBe("paused");
    const latest = getConnectorHealthHistory(db, "github")[0];
    expect(latest?.toState).toBe("paused");
    expect(latest?.reason).toBe("connector paused");
  });

  test("a no-scheduler pause reports the scheduler row's error, not a stale health last_error", () => {
    const { idx, db } = setupWithDb();
    seedStaleErrors(idx, db);
    idx.pauseConnectorSync("github");
    expect(idx.persistedConnectorStatuses("github")[0]?.lastError).toBe("scheduler error");
  });

  test("resumeConnectorSync clears the paused health state", () => {
    const { idx, db } = setupWithDb();
    idx.pauseConnectorSync("github");
    idx.resumeConnectorSync("github");
    const status = idx.persistedConnectorStatuses("github")[0];
    // "healthy", not merely "not paused": a paused health state would keep a later scheduler
    // from dispatching this connector (SKIP_HEALTH_STATES).
    expect(status?.healthState).toBe("healthy");
    expect(status?.lastError).toBeNull();
    expect(getConnectorHealthHistory(db, "github")[0]?.reason).toBe("connector resumed");
  });

  test("a no-scheduler pause reports what SyncScheduler.pause reports", () => {
    const viaIndex = setupWithDb();
    seedStaleErrors(viaIndex.idx, viaIndex.db);
    viaIndex.idx.pauseConnectorSync("github");

    const viaSched = setupWithDb();
    seedStaleErrors(viaSched.idx, viaSched.db);
    const sched = new SyncScheduler(
      {
        ...unboundSyncCapabilities(),
        db: viaSched.db,
        vault: createMemoryVault(),
        logger: pino({ level: "silent" }),
        rateLimiter: new ProviderRateLimiter(),
        sandboxCwd: os.tmpdir(),
        credentialFor: () => ({ credential: "personal" }),
        runTeamList: async () => [],
        depth: "full",
      },
      {},
      { initialOnline: false },
    );
    sched.pause("github");

    const a = viaIndex.idx.persistedConnectorStatuses("github")[0];
    const b = viaSched.idx.persistedConnectorStatuses("github")[0];
    expect(a?.lastError).toBe(b?.lastError ?? null);
    expect(a?.healthState).toBe(b?.healthState ?? "");
    expect(a?.healthState).toBe("paused");
  });

  test("resumeConnectorSync throws for unknown service", () => {
    const { idx } = setup();
    expect(() => idx.resumeConnectorSync("unknown")).toThrow(/Unknown connector/);
  });

  test("clearConnectorSyncCursor succeeds for known connector", () => {
    const { idx } = setup();
    idx.recordSync("github", "cursor-token");
    expect(() => idx.clearConnectorSyncCursor("github")).not.toThrow();
  });

  test("clearConnectorSyncCursor throws for unknown connector", () => {
    const { idx } = setup();
    expect(() => idx.clearConnectorSyncCursor("unknown")).toThrow(/Unknown connector/);
  });

  test("setConnectorSyncIntervalMs updates the interval", () => {
    const { idx, now } = setup();
    idx.setConnectorSyncIntervalMs("github", 120_000, now);
    expect(idx.persistedConnectorStatuses("github")[0]?.intervalMs).toBe(120_000);
  });
});

// ---------------------------------------------------------------------------
// setConnectorDepth / getConnectorDepth branches
// ---------------------------------------------------------------------------

describe("LocalIndex.setConnectorDepth branches", () => {
  test("setConnectorDepth inserts sync_state row when connector_id not present", () => {
    const idx = makeIndex();
    idx.setConnectorDepth("fresh-connector", "full");
    expect(idx.getConnectorDepth("fresh-connector")).toBe("full");
  });

  test("setConnectorDepth updates existing sync_state row", () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      `INSERT INTO sync_state (connector_id, last_sync_at, next_sync_token, depth) VALUES (?, NULL, NULL, ?)`,
      ["github", "summary"],
    );
    const idx = new LocalIndex(db);
    idx.setConnectorDepth("github", "metadata_only");
    expect(idx.getConnectorDepth("github")).toBe("metadata_only");
  });

  test("getConnectorDepth throws for connector with no sync_state", () => {
    const idx = makeIndex();
    expect(() => idx.getConnectorDepth("no-such-connector")).toThrow(/unknown connector/i);
  });
});

// ---------------------------------------------------------------------------
// V49 migration — connector depth default (summary -> full)
// ---------------------------------------------------------------------------

describe("LocalIndex schema V49 — connector depth default", () => {
  function insertSyncState(db: Database, connectorId: string, depth: string): void {
    db.run(
      `INSERT INTO sync_state (connector_id, last_sync_at, next_sync_token, depth) VALUES (?, NULL, NULL, ?)`,
      [connectorId, depth],
    );
  }

  function depthOf(db: Database, connectorId: string): string {
    const row = db.query(`SELECT depth FROM sync_state WHERE connector_id = ?`).get(connectorId) as
      | { depth: string }
      | undefined;
    if (row === undefined) {
      throw new Error(`missing sync_state row for ${connectorId}`);
    }
    return row.depth;
  }

  test("V49 backfills summary to full and leaves metadata_only alone", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 48);
    insertSyncState(db, "svc-summary", "summary");
    insertSyncState(db, "svc-metadata", "metadata_only");
    insertSyncState(db, "svc-full", "full");

    runIndexedSchemaMigrations(db, LocalIndex.SCHEMA_VERSION);

    expect(depthOf(db, "svc-summary")).toBe("full");
    expect(depthOf(db, "svc-metadata")).toBe("metadata_only");
    expect(depthOf(db, "svc-full")).toBe("full");
    db.close();
  });

  test("V49 is idempotent", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 48);
    insertSyncState(db, "svc-summary", "summary");
    insertSyncState(db, "svc-metadata", "metadata_only");

    runIndexedSchemaMigrations(db, LocalIndex.SCHEMA_VERSION);
    runIndexedSchemaMigrations(db, LocalIndex.SCHEMA_VERSION);

    expect(depthOf(db, "svc-summary")).toBe("full");
    expect(depthOf(db, "svc-metadata")).toBe("metadata_only");
    db.close();
  });

  test("V57 (via the migration RUNNER, not direct SQL) creates cu_session/cu_action and reaches user_version=57", () => {
    // `computer-use-v57.test.ts` exercises `COMPUTER_USE_V57_SQL` directly, which proves the DDL is
    // valid SQL but not that `runIndexedSchemaMigrations` actually applies it on the real 56→57
    // transition (registration in `INDEXED_SCHEMA_STEPS`, the transaction wrapper, and the
    // `user_version` bump are all a SEPARATE code path from running the SQL by hand).
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 56);
    expect(db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(
      56,
    );

    runIndexedSchemaMigrations(db, 57);

    expect(db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(
      57,
    );
    const tables = db
      .query<{ name: string }, []>(
        `SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'cu_%' ORDER BY name`,
      )
      .all()
      .map((r) => r.name);
    expect(tables).toEqual(["cu_action", "cu_session"]);
    db.close();
  });
});
