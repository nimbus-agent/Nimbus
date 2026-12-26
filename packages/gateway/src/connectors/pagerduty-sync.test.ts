import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import {
  boundTestCapabilities,
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  EMPTY_NIMBUS_VAULT,
  silentSyncContextExtras,
  syncTestContext,
  testConnectorSyncNoop,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { createPagerdutySyncable } from "./pagerduty-sync.ts";
import {
  isoHoursAgo,
  readIncidentMetadata,
  runOneSync,
  stubPagerdutyPages,
} from "./testing/pagerduty-sync.test-helpers.ts";

describeWithFetchRestore("pagerduty-sync", () => {
  testConnectorSyncNoop(
    "no-op when credentials missing",
    () => createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} }),
    EMPTY_NIMBUS_VAULT,
  );

  test("no-op when token is empty string", async () => {
    const sync = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
    const ctxDb = createMemoryIndexDb();
    const ctxVault = createStubVault({ "pagerduty.api_token": "" });
    const ctx = {
      vault: ctxVault,
      db: ctxDb,
      ...silentSyncContextExtras(),
      ...boundTestCapabilities(ctxDb, ctxVault, "pagerduty"),
    };
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(0);
  });

  test("whitespace-only token is treated as missing → noop", async () => {
    const sync = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
    const ctx = syncTestContext(
      createMemoryIndexDb(),
      createStubVault({ "pagerduty.api_token": "   " }),
      "pagerduty",
    );
    const result = await sync.sync(ctx, null);
    expect(result.itemsUpserted).toBe(0);
    expect(result.cursor).toBeNull();
  });

  // ── historyFloorMs opt-in ────────────────────────────────────────────────

  test("a cold start honours historyFloorMs", async () => {
    const { calls } = stubPagerdutyPages([{ incidents: [], more: false }]);
    const db = createMemoryIndexDb();
    const floorMs = Date.now() - 200 * 86_400_000;
    const ctx = {
      ...syncTestContext(db, createStubVault({ "pagerduty.api_token": "t" }), "pagerduty"),
      historyFloorMs: floorMs,
    };
    const syncable = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
    await syncable.sync(ctx, null);

    const since = new URL(calls[0] ?? "").searchParams.get("since") ?? "";
    expect(Date.parse(since)).toBeCloseTo(floorMs, -4);
  });

  test("an established cursor beats historyFloorMs", async () => {
    const cursorIso = isoHoursAgo(2);
    const { calls } = stubPagerdutyPages([{ incidents: [], more: false }]);
    const db = createMemoryIndexDb();
    const ctx = {
      ...syncTestContext(db, createStubVault({ "pagerduty.api_token": "t" }), "pagerduty"),
      historyFloorMs: Date.now() - 200 * 86_400_000,
    };
    const syncable = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
    const cursor = encodeNimbusJsonCursor("nimbus-pd2:", { lastUpdated: cursorIso });
    await syncable.sync(ctx, cursor);

    expect(new URL(calls[0] ?? "").searchParams.get("since")).toBe(cursorIso);
  });
});

describeWithFetchRestore("pagerduty on-call refresh pacing (MB3)", () => {
  const FAST = { pagerduty: { requestsPerMinute: 6000, burstSize: 100 } };

  function pacingCtx(db: Database): ReturnType<typeof syncTestContext> {
    return {
      ...syncTestContext(db, createStubVault({ "pagerduty.api_token": "t" }), "pagerduty"),
      rateLimiter: new ProviderRateLimiter(FAST),
    };
  }

  function stubAll(): { paths: string[] } {
    const paths: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const u = new URL(urlFromFetchInput(input));
      paths.push(u.pathname);
      if (u.pathname === "/incidents")
        return new Response(JSON.stringify({ incidents: [], more: false }));
      if (u.pathname === "/oncalls")
        return new Response(JSON.stringify({ oncalls: [], more: false }));
      if (u.pathname === "/services")
        return new Response(JSON.stringify({ services: [], more: false }));
      return new Response("{}", { status: 400 });
    }) as typeof fetch;
    return { paths };
  }

  function ocAtOf(cursor: string | null): unknown {
    const raw = (cursor ?? "").slice("nimbus-pd2:".length);
    return (JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { ocAt?: number }).ocAt;
  }

  test("a cursor-less sync runs the incident sync and the on-call step, and records ocAt", async () => {
    const db = createMemoryIndexDb();
    try {
      const { paths } = stubAll();
      const syncable = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
      const r = await syncable.sync(pacingCtx(db), null);
      expect(paths).toEqual(["/incidents", "/users/me", "/oncalls", "/services"]);
      expect(typeof ocAtOf(r.cursor)).toBe("number");
      expect(r.itemsUpserted).toBe(0);
    } finally {
      db.close();
    }
  });

  test("a fresh ocAt makes no on-call request and the cursor keeps it; an old one refreshes", async () => {
    const db = createMemoryIndexDb();
    try {
      const { paths } = stubAll();
      const syncable = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
      const fresh = Date.now() - 60_000;
      const cur = encodeNimbusJsonCursor("nimbus-pd2:", {
        lastUpdated: isoHoursAgo(1),
        ocAt: fresh,
      });
      const r = await syncable.sync(pacingCtx(db), cur);
      expect(paths).toEqual(["/incidents"]);
      expect(ocAtOf(r.cursor)).toBe(fresh);
      paths.length = 0;
      const old = encodeNimbusJsonCursor("nimbus-pd2:", {
        lastUpdated: isoHoursAgo(1),
        ocAt: Date.now() - 16 * 60_000,
      });
      await syncable.sync(pacingCtx(db), old);
      expect(paths).toContain("/oncalls");
      // An old cursor without ocAt decodes and refreshes at once.
      paths.length = 0;
      await syncable.sync(
        pacingCtx(db),
        encodeNimbusJsonCursor("nimbus-pd2:", { lastUpdated: isoHoursAgo(1) }),
      );
      expect(paths).toContain("/oncalls");
    } finally {
      db.close();
    }
  });

  test("a failing incident list keeps the old ocAt and still advances an old one", async () => {
    const db = createMemoryIndexDb();
    try {
      globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
        const u = new URL(urlFromFetchInput(input));
        if (u.pathname === "/incidents") return new Response("{}", { status: 500 });
        return new Response("{}", { status: 400 });
      }) as typeof fetch;
      const syncable = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
      const fresh = Date.now() - 1000;
      const r = await syncable.sync(
        pacingCtx(db),
        encodeNimbusJsonCursor("nimbus-pd2:", { lastUpdated: isoHoursAgo(1), ocAt: fresh }),
      );
      expect(ocAtOf(r.cursor)).toBe(fresh);
      const r2 = await syncable.sync(
        pacingCtx(db),
        encodeNimbusJsonCursor("nimbus-pd2:", { lastUpdated: isoHoursAgo(1), ocAt: 5 }),
      );
      expect(ocAtOf(r2.cursor) as number).toBeGreaterThan(5);
    } finally {
      db.close();
    }
  });

  test("the on-call step failing never fails the incident sync", async () => {
    const db = createMemoryIndexDb();
    try {
      const ctx = pacingCtx(db);
      const boom = {
        ...ctx,
        replaceItemSet: () => {
          throw new Error("boom");
        },
      };
      stubAll();
      const syncable = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
      const r = await syncable.sync(boom, null);
      expect(r.itemsUpserted).toBe(0);
      expect(typeof ocAtOf(r.cursor)).toBe("number");
    } finally {
      db.close();
    }
  });
});

describeWithFetchRestore("PagerDuty resolution time (Phase 10 IC2)", () => {
  function pdRow(id: string, status: string, extra: Record<string, unknown>): unknown {
    return {
      id,
      title: `Incident ${id}`,
      status,
      updated_at: isoHoursAgo(1),
      created_at: isoHoursAgo(3),
      ...extra,
    };
  }

  test("a resolved incident records resolved_at_ms and status_changed_at_ms from last_status_change_at", async () => {
    const changed = isoHoursAgo(2);
    const db = await runOneSync([pdRow("R1", "resolved", { last_status_change_at: changed })]);
    try {
      const meta = readIncidentMetadata(db, "R1");
      expect(meta.resolved_at_ms).toBe(Date.parse(changed));
      expect(meta.status_changed_at_ms).toBe(Date.parse(changed));
      expect(meta.meta_v).toBe(2);
    } finally {
      db.close();
    }
  });

  test("an acknowledged incident records only status_changed_at_ms", async () => {
    const changed = isoHoursAgo(2);
    const db = await runOneSync([pdRow("A1", "acknowledged", { last_status_change_at: changed })]);
    try {
      const meta = readIncidentMetadata(db, "A1");
      expect(meta.status_changed_at_ms).toBe(Date.parse(changed));
      expect(Object.hasOwn(meta, "resolved_at_ms")).toBe(false);
    } finally {
      db.close();
    }
  });

  test("a resolved incident without last_status_change_at, or with an unparseable one, writes neither key", async () => {
    const db = await runOneSync([
      pdRow("N1", "resolved", {}),
      pdRow("N2", "resolved", { last_status_change_at: "not a date" }),
    ]);
    try {
      for (const id of ["N1", "N2"]) {
        const meta = readIncidentMetadata(db, id);
        expect(Object.hasOwn(meta, "resolved_at_ms")).toBe(false);
        expect(Object.hasOwn(meta, "status_changed_at_ms")).toBe(false);
      }
    } finally {
      db.close();
    }
  });

  test("a stored nimbus-pd1: cursor is a cold start over the floor; a nimbus-pd2: cursor round-trips", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      urls.push(url);
      return new Response(JSON.stringify({ incidents: [], more: false }), { status: 200 });
    }) as typeof fetch;
    const db = createMemoryIndexDb();
    try {
      const syncable = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
      const ctx = (): ReturnType<typeof syncTestContext> =>
        syncTestContext(db, createStubVault({ "pagerduty.api_token": "t" }), "pagerduty");
      const recent = isoHoursAgo(1);
      await syncable.sync(ctx(), encodeNimbusJsonCursor("nimbus-pd1:", { lastUpdated: recent }));
      const coldSince = new URL(urls[0] ?? "").searchParams.get("since") ?? "";
      expect(Date.parse(coldSince)).toBeLessThan(Date.now() - 20 * 86_400_000);
      urls.length = 0;
      await syncable.sync(ctx(), encodeNimbusJsonCursor("nimbus-pd2:", { lastUpdated: recent }));
      expect(new URL(urls[0] ?? "").searchParams.get("since")).toBe(recent);
    } finally {
      db.close();
    }
  });
});
