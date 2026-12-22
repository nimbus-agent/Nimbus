import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { insertUserMcpConnector } from "../connectors/user-mcp-store.ts";
import { createUserMcpSyncable } from "../connectors/user-mcp-sync.ts";
import { recordSyncEgress } from "../egress/sync-egress.ts";
import { LocalIndex } from "../index/local-index.ts";
import { createMemoryVault, openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import { SyncScheduler } from "./scheduler.ts";
import { okSyncable, testContext } from "./testing/scheduler.test-helpers.ts";
import type { Syncable, SyncResult, SyncRuntimeContext } from "./types.ts";

describe("SyncScheduler — error-path + lifecycle branch coverage", () => {
  describe("appendSyncEgress", () => {
    test("an unbound ext_ job with a blank declared credential appends no sync.run row; with it set, exactly one", async () => {
      const db = openMemoryIndexDatabase();
      const vault = createMemoryVault();
      const ctx: SyncRuntimeContext = {
        ...testContext(db),
        vault,
        extensionCredentialsFor: (id) =>
          id === "ext_a_b" ? { token: { env: "T", vaultKey: "ext.ext_a_b.token" } } : undefined,
      };
      const rows: Array<{ destination: string; sourceType: string; method: string }> = [];
      const sched = new SyncScheduler(ctx, undefined, {
        appendSyncEgress: (r) => rows.push(r),
      });
      sched.register(okSyncable("ext_a_b"));

      await sched.forceSync("ext_a_b");
      expect(rows).toHaveLength(0);

      await vault.set("ext.ext_a_b.token", "secret");
      await sched.forceSync("ext_a_b");
      await sched.stop();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ destination: "ext_a_b", method: "sync.run" });
    });

    test("a sync run appends exactly one per-run sync egress row before syncing", async () => {
      const db = openMemoryIndexDatabase();
      const ctx = testContext(db);
      const rows: Array<{ destination: string; sourceType: string; method: string }> = [];
      let syncCalls = 0;
      const sched = new SyncScheduler(ctx, undefined, {
        appendSyncEgress: (r) => rows.push(r),
      });
      sched.register({
        serviceId: "egress-svc",
        defaultIntervalMs: 60_000,
        initialSyncDepthDays: 30,
        async sync(): Promise<SyncResult> {
          syncCalls++;
          return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
        },
      });

      await sched.forceSync("egress-svc");
      await sched.stop();

      expect(syncCalls).toBe(1);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ destination: "egress-svc", sourceType: "sync" });
    });

    test("appendSyncEgress fires again on a second run — one row per run, not per registration", async () => {
      const db = openMemoryIndexDatabase();
      const ctx = testContext(db);
      const rows: Array<{ destination: string; sourceType: string; method: string }> = [];
      const sched = new SyncScheduler(ctx, undefined, {
        appendSyncEgress: (r) => rows.push(r),
      });
      sched.register({
        serviceId: "egress-svc-2",
        defaultIntervalMs: 60_000,
        initialSyncDepthDays: 30,
        async sync(): Promise<SyncResult> {
          return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
        },
      });

      await sched.forceSync("egress-svc-2");
      await sched.forceSync("egress-svc-2");
      await sched.stop();

      expect(rows).toHaveLength(2);
    });

    test("a failing egress append aborts the run — the connector's sync() is never called", async () => {
      const db = openMemoryIndexDatabase();
      const ctx = testContext(db);
      let synced = false;
      const sched = new SyncScheduler(ctx, undefined, {
        appendSyncEgress: () => {
          throw new Error("ledger down");
        },
      });
      sched.register({
        serviceId: "egress-fail-svc",
        defaultIntervalMs: 60_000,
        initialSyncDepthDays: 30,
        async sync(): Promise<SyncResult> {
          synced = true;
          return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
        },
      });

      await sched.forceSync("egress-fail-svc").catch(() => {});
      await sched.stop();

      expect(synced).toBe(false);
    });

    test("omitting appendSyncEgress leaves sync behavior unchanged (existing callers construct as-is)", async () => {
      const db = openMemoryIndexDatabase();
      const ctx = testContext(db);
      const sched = new SyncScheduler(ctx);
      let syncCalls = 0;
      sched.register({
        serviceId: "no-egress-svc",
        defaultIntervalMs: 60_000,
        initialSyncDepthDays: 30,
        async sync(): Promise<SyncResult> {
          syncCalls++;
          return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
        },
      });

      await sched.forceSync("no-egress-svc");
      await sched.stop();

      expect(syncCalls).toBe(1);
    });

    // I29 CRITICAL 1: a connector with NO Vault credential must not ledger `sync` egress at all —
    // its own `sync()` already short-circuits to a noop without touching the network, so an
    // unconditional append before every run fabricated an "authorized" row for a call that
    // provably never left the machine. `github` is a real `connector-secrets-manifest.ts` entry
    // (`["github.pat"]`); `testContext`'s vault (`createMemoryVault()`) starts empty, so this is
    // exactly the "empty Vault" scenario the review's executed proof describes.
    test("a registered connector with no Vault credential ledgers ZERO sync egress rows on a forced sync", async () => {
      const db = openMemoryIndexDatabase();
      const ctx = testContext(db);
      const rows: Array<{ destination: string; sourceType: string; method: string }> = [];
      let syncCalls = 0;
      const sched = new SyncScheduler(ctx, undefined, {
        appendSyncEgress: (r) => rows.push(r),
      });
      sched.register({
        serviceId: "github",
        defaultIntervalMs: 60_000,
        initialSyncDepthDays: 30,
        async sync(): Promise<SyncResult> {
          syncCalls++;
          return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
        },
      });

      await sched.forceSync("github");
      await sched.stop();

      // The connector's own sync() is not run at all: the scheduler records the no-op itself.
      expect(syncCalls).toBe(0);
      expect(rows).toHaveLength(0);
    });

    test("the SAME connector ledgers a row once its Vault credential is set", async () => {
      const db = openMemoryIndexDatabase();
      const ctx = testContext(db);
      await ctx.vault.set("github.pat", "t");
      const rows: Array<{ destination: string; sourceType: string; method: string }> = [];
      const sched = new SyncScheduler(ctx, undefined, {
        appendSyncEgress: (r) => rows.push(r),
      });
      sched.register({
        serviceId: "github",
        defaultIntervalMs: 60_000,
        initialSyncDepthDays: 30,
        async sync(): Promise<SyncResult> {
          return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
        },
      });

      await sched.forceSync("github");
      await sched.stop();

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ destination: "github", sourceType: "sync" });
    });

    test("multiple unconfigured cloud connectors, force-synced, ledger ZERO rows total", async () => {
      const db = openMemoryIndexDatabase();
      const ctx = testContext(db);
      const rows: Array<{ destination: string; sourceType: string; method: string }> = [];
      const sched = new SyncScheduler(ctx, undefined, {
        appendSyncEgress: (r) => rows.push(r),
      });
      for (const serviceId of ["github", "slack", "notion"]) {
        sched.register({
          serviceId,
          defaultIntervalMs: 60_000,
          initialSyncDepthDays: 30,
          async sync(): Promise<SyncResult> {
            return {
              cursor: null,
              itemsUpserted: 0,
              itemsDeleted: 0,
              hasMore: false,
              durationMs: 0,
            };
          },
        });
      }

      await Promise.all(["github", "slack", "notion"].map((id) => sched.forceSync(id)));
      await sched.stop();

      expect(rows).toHaveLength(0);
    });
  });
});

describe("per-service capability binding", () => {
  // The scoping MUST bind per service, not per gateway: `syncBase` in assemble.ts is built once and
  // shared by every connector, so binding there would scope all of them to whichever id was passed
  // first. `runJob` and `syncContextFor` are the first points that know the service.
  function ctxWithVaultSpy(db: Database): { ctx: SyncRuntimeContext; asked: string[] } {
    const asked: string[] = [];
    // Every key answers non-blank, so the service counts as configured and its `sync()` runs:
    // an unconfigured service's run is skipped before the syncable could read anything.
    const vault = {
      get: (key: string) => {
        asked.push(key);
        return Promise.resolve("seeded");
      },
    } as unknown as SyncRuntimeContext["vault"];
    return { ctx: { ...testContext(db), vault }, asked };
  }

  function secretReadingSyncable(serviceId: string): Syncable {
    return {
      serviceId,
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(ctx): Promise<SyncResult> {
        // `base_url`, not the first manifest key: the scheduler's configured-check reads keys in
        // manifest order and stops at the first non-blank one (`jira.api_token`), so only a later
        // key proves the read came from the syncable's bound `getSecret`.
        await ctx.getSecret?.("base_url" as never);
        return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    };
  }

  test("getSecret prefixes the service whose job is running", async () => {
    // One syncable per scheduler: registering several makes the scheduler run all of them, and
    // `isConnectorConfigured` probes each one's vault keys, which is normal behaviour rather than a
    // scoping violation. Isolating keeps the assertion about the capability.
    async function keysAskedDuring(serviceId: string): Promise<string[]> {
      const db = openMemoryIndexDatabase();
      LocalIndex.ensureSchema(db);
      const { ctx, asked } = ctxWithVaultSpy(db);
      const scheduler = new SyncScheduler(ctx);
      scheduler.register(secretReadingSyncable(serviceId));
      await scheduler.forceSync(serviceId);
      return asked;
    }

    expect(await keysAskedDuring("jira")).toContain("jira.base_url");
    expect(await keysAskedDuring("linear")).toContain("linear.base_url");

    // The same key NAME, bound to a different service, resolves a different vault key. That is the
    // whole property: today `ctx.vault.get("jira.api_token")` works from inside linear's syncable.
    const fromLinear = await keysAskedDuring("linear");
    expect(fromLinear.filter((k) => k.startsWith("jira."))).toEqual([]);
  });

  test("syncContextFor binds capabilities too — the targeted-fetch path", async () => {
    // assemble.ts routes POST /v1/items/fetch through syncContextFor, NOT runJob. A capability
    // bound only in runJob would be undefined here and, being Partial during the migration, would
    // fail silently rather than at compile time.
    const db = openMemoryIndexDatabase();
    LocalIndex.ensureSchema(db);
    const { ctx, asked } = ctxWithVaultSpy(db);
    const scheduler = new SyncScheduler(ctx);

    const fetchCtx = scheduler.syncContextFor("jira");
    expect(typeof fetchCtx.getSecret).toBe("function");
    await fetchCtx.getSecret?.("api_token" as never);
    expect(asked).toEqual(["jira.api_token"]);
  });
});

// I29: a registered user MCP server is picked up by this scheduler, but its "sync" only ensures the
// server process is running — no connector request — so the REAL appender (`recordSyncEgress`)
// must append nothing for it, decided from the `user_mcp_connector` row rather than a caller flag.
describe("appendSyncEgress — user MCP servers append no sync.run row", () => {
  function egressCount(db: Database, destination: string): number {
    return (
      db
        .query(
          "SELECT COUNT(*) AS n FROM egress_ledger WHERE source_type = 'sync' AND destination = ?",
        )
        .get(destination) as { n: number }
    ).n;
  }

  test("a run for a registered user-MCP id appends 0 rows; a normal connector still appends 1", async () => {
    const db = openMemoryIndexDatabase();
    insertUserMcpConnector(db, {
      service_id: "mcp_local_tool",
      command: "node",
      args_json: "[]",
      read_paths_json: "[]",
      net_hosts_json: "[]",
      model_access: 0,
    });
    const sched = new SyncScheduler(testContext(db), undefined, {
      appendSyncEgress: (row) => recordSyncEgress(db, { ...row, now: Date.now() }),
    });
    let ensured = 0;
    sched.register(
      createUserMcpSyncable("mcp_local_tool", async () => {
        ensured += 1;
      }),
    );
    sched.register({
      serviceId: "egress-normal-svc",
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(): Promise<SyncResult> {
        return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    });

    // The normal connector first: a forced run's trailing tick would otherwise pick it up as due
    // and run it a second time.
    await sched.forceSync("egress-normal-svc");
    await sched.forceSync("mcp_local_tool");
    await sched.stop();

    expect(ensured).toBeGreaterThanOrEqual(1);
    expect(egressCount(db, "mcp_local_tool")).toBe(0);
    expect(egressCount(db, "egress-normal-svc")).toBe(1);
  });
});
