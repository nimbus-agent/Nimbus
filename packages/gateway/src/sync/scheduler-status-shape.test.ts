import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import os from "node:os";
import pino from "pino";
import { transitionHealth } from "../connectors/health.ts";
import { LocalIndex } from "../index/local-index.ts";
import { createMemoryVault } from "../testing/bun-test-support.ts";
import { ProviderRateLimiter } from "./rate-limiter.ts";
import { SyncScheduler } from "./scheduler.ts";
import { unboundSyncCapabilities } from "./sync-capabilities.ts";
import type { Syncable, SyncResult, SyncRuntimeContext } from "./types.ts";

function setup(): { idx: LocalIndex; sched: SyncScheduler; db: Database } {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const idx = new LocalIndex(db);
  const ctx: SyncRuntimeContext = {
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
  const sched = new SyncScheduler(ctx, {}, { initialOnline: false });
  return { idx, sched, db };
}

const noop: Syncable = {
  serviceId: "github",
  defaultIntervalMs: 60_000,
  initialSyncDepthDays: 30,
  async sync(): Promise<SyncResult> {
    return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
  },
};

describe("SyncScheduler.getStatus — depth + enabled shape (V21)", () => {
  test("returns depth='full' and enabled=true for a fresh connector", () => {
    const { sched } = setup();
    sched.register(noop);
    const statuses = sched.getStatus("github");
    expect(statuses).toHaveLength(1);
    const s = statuses[0];
    expect(s).toBeDefined();
    expect(s!.depth).toBe("full");
    expect(s!.enabled).toBe(true);
  });

  test("reflects persisted depth after setConnectorDepth", () => {
    const { idx, sched } = setup();
    sched.register(noop);
    idx.setConnectorDepth("github", "full");
    const statuses = sched.getStatus("github");
    expect(statuses).toHaveLength(1);
    const s = statuses[0];
    expect(s).toBeDefined();
    expect(s!.depth).toBe("full");
    expect(s!.enabled).toBe(true);
  });

  test("enabled=false after pause", () => {
    const { sched } = setup();
    sched.register(noop);
    sched.pause("github");
    const statuses = sched.getStatus("github");
    expect(statuses).toHaveLength(1);
    const s = statuses[0];
    expect(s).toBeDefined();
    expect(s!.enabled).toBe(false);
  });
});

describe("SyncScheduler.getStatus: the error of a refused sign-in", () => {
  test("says the sign-in was refused, not the older error of another kind", () => {
    const { idx, sched, db } = setup();
    sched.register(noop);
    db.run("UPDATE scheduler_state SET error_msg = 'ECONNRESET' WHERE service_id = 'github'");
    transitionHealth(db, "github", { type: "unauthenticated" });
    // The scheduler's answer and the one read from the database without it must agree.
    for (const status of [
      sched.getStatus("github")[0],
      idx.persistedConnectorStatuses("github")[0],
    ]) {
      expect(status).toMatchObject({
        healthState: "unauthenticated",
        lastError: "HTTP 401/403 — token expired or revoked",
      });
    }
  });
});
