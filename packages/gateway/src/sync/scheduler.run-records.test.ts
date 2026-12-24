import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { getConnectorHealth } from "../connectors/health.ts";
import { dbRun } from "../db/write.ts";
import { setGatewayEventBroadcast } from "../ipc/gateway-events.ts";
import { createMemoryVault, openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import { SyncScheduler } from "./scheduler.ts";
import { loadSchedulerState } from "./scheduler-store.ts";
import {
  okSyncable,
  sleep,
  testContext,
  throwingSyncable,
} from "./testing/scheduler.test-helpers.ts";
import {
  RateLimitError,
  type Syncable,
  type SyncResult,
  type SyncRuntimeContext,
  syncNoopResult,
} from "./types.ts";

describe("SyncScheduler — one-shot history floor", () => {
  /** A syncable that records the `historyFloorMs` it was handed on each run. */
  function recordingSyncable(
    seen: Array<number | undefined>,
    onRun?: (call: number) => void,
  ): Syncable {
    let calls = 0;
    return {
      serviceId: "jira",
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(ctx): Promise<SyncResult> {
        seen.push(ctx.historyFloorMs);
        calls += 1;
        onRun?.(calls);
        return { cursor: "c1", itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    };
  }

  /** `jira` is a real manifest id: seed its credential so the run is not skipped as unconfigured. */
  async function jiraContext(db: Database): Promise<SyncRuntimeContext> {
    const ctx = testContext(db);
    await ctx.vault.set("jira.api_token", "t");
    return ctx;
  }

  test("setHistoryFloor reaches the connector on the next run", async () => {
    const db = openMemoryIndexDatabase();
    const seen: Array<number | undefined> = [];
    const sched = new SyncScheduler(await jiraContext(db));
    sched.register(recordingSyncable(seen));

    const floor = Date.parse("2024-01-01T00:00:00.000Z");
    sched.setHistoryFloor("jira", floor);
    await sched.forceSync("jira");
    sched.stop();

    expect(seen).toEqual([floor]);
  });

  test("the floor is consumed by a successful run and not reused", async () => {
    const db = openMemoryIndexDatabase();
    const seen: Array<number | undefined> = [];
    const sched = new SyncScheduler(await jiraContext(db));
    sched.register(recordingSyncable(seen));

    sched.setHistoryFloor("jira", 1_700_000_000_000);
    await sched.forceSync("jira");
    await sched.forceSync("jira");
    sched.stop();

    expect(seen).toEqual([1_700_000_000_000, undefined]);
  });

  test("a rate-limited run KEEPS the floor for the retry", async () => {
    // The scheduler returns without persisting a cursor on RateLimitError, so
    // the next attempt is still a cold start. Dropping the floor here would
    // silently narrow the retry back to 30 days and the backfill would never
    // complete.
    const db = openMemoryIndexDatabase();
    const seen: Array<number | undefined> = [];
    const sched = new SyncScheduler(await jiraContext(db), {}, { random: () => 0 });
    sched.register(
      recordingSyncable(seen, (call) => {
        if (call === 1) {
          throw new RateLimitError(new Date(Date.now() + 1000), "rate limited");
        }
      }),
    );

    sched.setHistoryFloor("jira", 1_700_000_000_000);
    await sched.forceSync("jira").catch(() => undefined);
    await sched.forceSync("jira");
    sched.stop();

    expect(seen).toEqual([1_700_000_000_000, 1_700_000_000_000]);
  });
});

describe("SyncScheduler records whether a run had a credential at all (F6/F13)", () => {
  afterEach(() => setGatewayEventBroadcast(undefined));

  // For tests counting `sync()` calls after `forceSync`: each finished job's `.finally` re-runs
  // `tick()`, and at 10 ms a slow runner finds the next run due right behind the forced one.
  const FORCE_ONLY_MS = 3_600_000;
  /**
   * ~90 registered syncables short-circuit to a network-free no-op when unconfigured, and the
   * scheduler recorded `sync_success` after every run regardless, so a connector nobody set up
   * showed `healthy` and a fresh `lastSyncAt` to `getConnectorStatus`, `nimbus doctor` and
   * `connector list`. `isConnectorConfigured` was already computed here, for the I29 egress gate.
   */
  function syncableNamed(serviceId: string, onRun: () => void, intervalMs = 10): Syncable {
    return {
      serviceId,
      defaultIntervalMs: intervalMs,
      initialSyncDepthDays: 30,
      async sync(): Promise<SyncResult> {
        onRun();
        return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    };
  }

  test("a run with no credential does not call sync() and leaves the connector not_configured", async () => {
    // The scheduler already knows the answer before `sync()`: running it anyway only made each
    // connector re-probe the Vault (one `secret-tool` spawn per key on Linux) to reach the same no-op.
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    let runs = 0;
    const sched = new SyncScheduler(ctx, {});
    // `jenkins` has manifest keys and the memory vault holds none of them.
    sched.register(syncableNamed("jenkins", () => (runs += 1)));
    sched.start();
    await sleep(120);
    await sched.stop();

    expect(runs).toBe(0);
    expect(getConnectorHealth(db, "jenkins").state).toBe("not_configured");
    // Nothing was synced, so nothing says when it last was.
    expect(loadSchedulerState(db, "jenkins")?.last_sync_at).toBeNull();
  });

  test("the skipped run is not recorded as a sync", async () => {
    // A connector nobody set up used to go through the success path: `nimbus connector list` showed
    // it `ok` with a last sync seconds ago, telemetry held a sync duration for it and counted a
    // `healthy` transition, the anomaly detector scored its durations, and every client was sent
    // a `sync.completed` event (the hook). What is kept: the cursor, a clean scheduler row, and
    // the next look at the normal interval. No `sync.run` egress row, as before.
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    const egress: unknown[] = [];
    const hooked: string[] = [];
    const sched = new SyncScheduler(
      ctx,
      {},
      {
        appendSyncEgress: (r) => egress.push(r),
        onConnectorSyncSuccess: (id) => hooked.push(id),
      },
    );
    let runs = 0;
    sched.register({
      serviceId: "jenkins",
      defaultIntervalMs: 600_000,
      initialSyncDepthDays: 30,
      async sync(_ctx, cursor): Promise<SyncResult> {
        runs += 1;
        return syncNoopResult(cursor, performance.now());
      },
    });
    dbRun(db, "UPDATE scheduler_state SET cursor = ? WHERE service_id = ?", ["kept", "jenkins"]);
    const before = Date.now();
    await sched.forceSync("jenkins");
    await sched.stop();

    expect(runs).toBe(0);
    const row = loadSchedulerState(db, "jenkins");
    expect(row?.status).toBe("ok");
    expect(row?.cursor).toBe("kept");
    expect(row?.consecutive_failures).toBe(0);
    expect(row?.error_msg).toBeNull();
    expect(row?.last_sync_at).toBeNull();
    expect(row?.next_sync_at ?? 0).toBeGreaterThanOrEqual(before + 600_000);
    expect(row?.next_sync_at ?? 0).toBeLessThanOrEqual(Date.now() + 600_000);
    expect(getConnectorHealth(db, "jenkins").state).toBe("not_configured");
    expect(egress).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS c FROM sync_telemetry").get()).toEqual({ c: 0 });
    expect(hooked).toEqual([]);
    expect(
      db
        .query("SELECT to_state FROM connector_health_history WHERE connector_id = ?")
        .all("jenkins"),
    ).toEqual([]);
  });

  test("a connector that synced and then lost its credential shows no last sync, as its freshness stamp already did", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    await ctx.vault.set("jenkins.api_token", "t");
    await ctx.vault.set("jenkins.base_url", "https://ci.example.test");
    await ctx.vault.set("jenkins.username", "u");
    const hooked: string[] = [];
    const sched = new SyncScheduler(ctx, {}, { onConnectorSyncSuccess: (id) => hooked.push(id) });
    let runs = 0;
    sched.register(syncableNamed("jenkins", () => (runs += 1)));
    await sched.forceSync("jenkins");
    expect(runs).toBe(1);
    const synced = loadSchedulerState(db, "jenkins")?.last_sync_at ?? null;
    expect(synced).not.toBeNull();
    expect(db.query("SELECT COUNT(*) AS c FROM sync_telemetry").get()).toEqual({ c: 1 });

    await ctx.vault.delete("jenkins.api_token");
    await ctx.vault.delete("jenkins.base_url");
    await ctx.vault.delete("jenkins.username");
    await sleep(5);
    await sched.forceSync("jenkins");
    await sched.stop();

    expect(runs).toBe(1);
    expect(getConnectorHealth(db, "jenkins").state).toBe("not_configured");
    // Also what clears the time an older version stamped on every skip.
    expect(loadSchedulerState(db, "jenkins")?.last_sync_at).toBeNull();
    expect(db.query("SELECT COUNT(*) AS c FROM sync_telemetry").get()).toEqual({ c: 1 });
    expect(hooked).toEqual(["jenkins"]);
  });

  test("the very first run of an unconfigured connector already reports not_configured", async () => {
    const db = openMemoryIndexDatabase();
    const sched = new SyncScheduler(testContext(db), {});
    sched.register(syncableNamed("jenkins", () => undefined));
    await sched.forceSync("jenkins");
    await sched.stop();

    expect(getConnectorHealth(db, "jenkins").state).toBe("not_configured");
    const row = db
      .query("SELECT configured, depth FROM sync_state WHERE connector_id = ?")
      .get("jenkins");
    expect(row).toEqual({ configured: 0, depth: "full" });
  });

  test("and announces no healthy transition", async () => {
    const db = openMemoryIndexDatabase();
    const seen: Array<{ method: string; params: Record<string, unknown> }> = [];
    setGatewayEventBroadcast((method, params) => seen.push({ method, params }));
    const sched = new SyncScheduler(testContext(db), {});
    sched.register(syncableNamed("jenkins", () => undefined));
    await sched.forceSync("jenkins");
    await sched.stop();

    const healthy = seen.filter(
      (e) =>
        e.method === "connector.healthChanged" &&
        e.params["name"] === "jenkins" &&
        e.params["health"] === "healthy",
    );
    expect(healthy).toEqual([]);
  });

  test("forceSync on an unconfigured service resolves without calling sync()", async () => {
    const db = openMemoryIndexDatabase();
    let runs = 0;
    const sched = new SyncScheduler(testContext(db), {});
    sched.register(syncableNamed("jenkins", () => (runs += 1)));
    await sched.forceSync("jenkins");
    await sched.stop();

    expect(runs).toBe(0);
  });

  test("a local-only service (filesystem) and a non-manifest id still call sync() with an empty Vault", async () => {
    // Neither has a manifest entry, so nothing in the Vault can say they are unconfigured.
    const db = openMemoryIndexDatabase();
    const seen: string[] = [];
    const sched = new SyncScheduler(testContext(db), {});
    sched.register(syncableNamed("filesystem", () => seen.push("filesystem")));
    sched.register(syncableNamed("user_mcp_local", () => seen.push("user_mcp_local")));
    await sched.forceSync("filesystem");
    await sched.forceSync("user_mcp_local");
    await sched.stop();

    expect(seen).toContain("filesystem");
    expect(seen).toContain("user_mcp_local");
  });

  test("an approved extension whose grant credentials are blank is not started; once set, it is", async () => {
    const db = openMemoryIndexDatabase();
    const vault = createMemoryVault();
    const ctx: SyncRuntimeContext = {
      ...testContext(db),
      vault,
      extensionCredentialsFor: (id) =>
        id === "ext_a_b" ? { token: { env: "T", vaultKey: "ext.ext_a_b.token" } } : undefined,
    };
    let runs = 0;
    const sched = new SyncScheduler(ctx, {});
    sched.register(syncableNamed("ext_a_b", () => (runs += 1), FORCE_ONLY_MS));

    await vault.set("ext.ext_a_b.token", "  ");
    await sched.forceSync("ext_a_b");
    expect(runs).toBe(0);

    await vault.set("ext.ext_a_b.token", "secret");
    await sched.forceSync("ext_a_b");
    await sched.stop();
    expect(runs).toBe(1);
  });

  describe("a warehouse connector pinned to a team credential", () => {
    function teamPinnedContext(db: Database): SyncRuntimeContext {
      return {
        ...testContext(db),
        credentialFor: (service) =>
          service === "snowflake"
            ? { credential: "team", teamEntry: "acme" }
            : { credential: "personal" },
      };
    }

    test("with the team entry's secrets set, sync() runs and one sync.run egress row is recorded", async () => {
      const db = openMemoryIndexDatabase();
      const ctx = teamPinnedContext(db);
      // The bare `snowflake.*` keys stay empty: a team run never reads them.
      await ctx.vault.set("teamvault.acme.snowflake.account", "acct");
      const egress: Array<{ destination: string; method: string }> = [];
      let runs = 0;
      const sched = new SyncScheduler(ctx, {}, { appendSyncEgress: (r) => egress.push(r) });
      sched.register(syncableNamed("snowflake", () => (runs += 1), FORCE_ONLY_MS));
      await sched.forceSync("snowflake");
      await sched.stop();

      expect(runs).toBe(1);
      expect(egress).toEqual([
        expect.objectContaining({ destination: "snowflake", method: "sync.run" }),
      ]);
      expect(getConnectorHealth(db, "snowflake").state).toBe("healthy");
    });

    test("with an empty team entry, the run is skipped and records no egress row", async () => {
      const db = openMemoryIndexDatabase();
      const ctx = teamPinnedContext(db);
      // A personal key does not count for a team-pinned service.
      await ctx.vault.set("snowflake.account", "acct");
      const egress: unknown[] = [];
      let runs = 0;
      const sched = new SyncScheduler(ctx, {}, { appendSyncEgress: (r) => egress.push(r) });
      sched.register(syncableNamed("snowflake", () => (runs += 1)));
      await sched.forceSync("snowflake");
      await sched.forceSync("snowflake");
      await sched.stop();

      expect(runs).toBe(0);
      expect(egress).toEqual([]);
      expect(getConnectorHealth(db, "snowflake").state).toBe("not_configured");
    });

    test("a personal warehouse keeps the manifest-key check", async () => {
      const db = openMemoryIndexDatabase();
      const ctx = testContext(db);
      let runs = 0;
      const sched = new SyncScheduler(ctx, {});
      sched.register(syncableNamed("snowflake", () => (runs += 1), FORCE_ONLY_MS));
      await sched.forceSync("snowflake");
      expect(runs).toBe(0);
      await ctx.vault.set("snowflake.account", "acct");
      await ctx.vault.set("snowflake.oauth_token", "t");
      await sched.forceSync("snowflake");
      await sched.stop();
      expect(runs).toBe(1);
    });
  });

  test("a run WITH a credential reports healthy", async () => {
    // The other direction: without this the fix could be "always not_configured", which would
    // report every working connector as unset.
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    await ctx.vault.set("jenkins.base_url", "https://ci.example.com");
    const sched = new SyncScheduler(ctx, {});
    sched.register(syncableNamed("jenkins", () => {}));
    sched.start();
    await sleep(120);
    await sched.stop();

    expect(getConnectorHealth(db, "jenkins").state).toBe("healthy");
  });
});

describe("sync_telemetry.items_dropped", () => {
  function telemetry(db: Database, service: string): Array<{ items_dropped: number }> {
    return db
      .query("SELECT items_dropped FROM sync_telemetry WHERE service = ? ORDER BY id")
      .all(service) as Array<{ items_dropped: number }>;
  }

  test("a success with `dropped` writes the sum of its three counts", async () => {
    const db = openMemoryIndexDatabase();
    const sched = new SyncScheduler(testContext(db));
    sched.register({
      ...okSyncable("drops"),
      async sync(): Promise<SyncResult> {
        return {
          cursor: null,
          itemsUpserted: 1,
          itemsDeleted: 0,
          hasMore: false,
          durationMs: 0,
          dropped: { undeclaredType: 1, malformed: 2, oversized: 4 },
        };
      },
    });
    await sched.forceSync("drops");
    await sched.stop();
    expect(telemetry(db, "drops")).toEqual([{ items_dropped: 7 }]);
  });

  test("a success without `dropped`, and a failed run, write 0", async () => {
    const db = openMemoryIndexDatabase();
    const sched = new SyncScheduler(testContext(db), {}, { random: () => 0 });
    sched.register(okSyncable("plain"));
    sched.register(throwingSyncable("boom", new Error("boom")));
    sched.register(throwingSyncable("rl", new RateLimitError(new Date(Date.now() + 60_000))));
    await sched.forceSync("plain");
    await sched.forceSync("boom").catch(() => undefined);
    await sched.forceSync("rl").catch(() => undefined);
    await sched.stop();
    // A tick between the forced runs may also start a due one, so count rows loosely.
    for (const service of ["plain", "boom", "rl"]) {
      const rows = telemetry(db, service);
      expect(rows.length).toBeGreaterThan(0);
      expect(new Set(rows.map((r) => r.items_dropped))).toEqual(new Set([0]));
    }
  });
});
