import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import pino from "pino";
import { registerFlagSyncables } from "../../../src/connectors/flag-syncables.ts";
import {
  createUnleashSyncable,
  UNLEASH_MAX_EVENT_LOOKUPS,
  UNLEASH_MAX_FEATURES_PER_PROJECT,
} from "../../../src/connectors/unleash-sync.ts";
import { LocalIndex } from "../../../src/index/local-index.ts";
import type { FeatureFlagBinding } from "../../../src/metrics/dora-config.ts";
import { ProviderRateLimiter } from "../../../src/sync/rate-limiter.ts";
import { buildSyncCapabilities } from "../../../src/sync/sync-capabilities.ts";
import type { Syncable, SyncContext } from "../../../src/sync/types.ts";
import { createMockVault } from "../../../src/vault/mock.ts";

interface RecordedReq {
  path: string;
  auth: string | null;
}

interface FakeConfig {
  projects: Array<{ id: string; name: string }>;
  featuresByProject: Record<string, unknown[]>;
  projectsStatus?: number;
  failProject?: string;
  /** `GET /api/admin/events/{name}` bodies by flag name; a number answers with that status. */
  eventsByFeature?: Record<string, unknown>;
}

interface Harness {
  vault: ReturnType<typeof createMockVault>;
  db: Database;
  ctx: SyncContext;
  /** `http://127.0.0.1:<port>`: plain http is accepted for a loopback host, as by the connector. */
  base: string;
  requests: RecordedReq[];
  cleanup: () => void;
}

function startHarness(config: FakeConfig, prefix = ""): Harness {
  const requests: RecordedReq[] = [];
  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      const u = new URL(req.url);
      requests.push({ path: u.pathname, auth: req.headers.get("authorization") });
      if (u.pathname === `${prefix}/api/admin/projects`) {
        if (config.projectsStatus !== undefined) {
          return new Response("error", { status: config.projectsStatus });
        }
        return Response.json({ version: 1, projects: config.projects });
      }
      const m = new RegExp(`^${prefix}/api/admin/projects/([^/]+)/features$`).exec(u.pathname);
      if (m !== null) {
        const id = decodeURIComponent(m[1] ?? "");
        if (id === config.failProject) return new Response("boom", { status: 500 });
        return Response.json({ version: 2, features: config.featuresByProject[id] ?? [] });
      }
      const ev = new RegExp(`^${prefix}/api/admin/events/([^/]+)$`).exec(u.pathname);
      if (ev !== null) {
        const body = config.eventsByFeature?.[decodeURIComponent(ev[1] ?? "")];
        if (typeof body === "number") return new Response("error", { status: body });
        return Response.json(body ?? { version: 1, events: [] });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const vault = createMockVault();
  return {
    vault,
    db,
    base: `http://127.0.0.1:${String(server.port)}`,
    requests,
    cleanup: () => {
      server.stop(true);
      db.close();
    },
    ctx: {
      ...buildSyncCapabilities({ vault, db, depth: "full" }, "unleash"),
      logger: pino({ level: "silent" }),
      rateLimiter: new ProviderRateLimiter({
        unleash: { requestsPerMinute: 600_000, burstSize: 10_000 },
      }),
      // The scheduler always sets the run's depth (as `createConnectorSyncFixture` does).
      depth: "full",
    } as SyncContext,
  };
}

function feature(name: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    type: "release",
    description: `Feature ${name}`,
    project: "web",
    stale: false,
    createdAt: "2026-01-02T03:04:05.000Z",
    environments: [{ name: "production", enabled: true }],
    tags: [{ type: "simple", value: "checkout" }],
    ...over,
  };
}

function rows(db: Database): Array<{ external_id: string; metadata: string; url: string | null }> {
  return db
    .query<{ external_id: string; metadata: string; url: string | null }, []>(
      "SELECT external_id, metadata, url FROM item WHERE service = 'unleash' ORDER BY external_id",
    )
    .all();
}

const syncable = (flagBindings?: () => readonly FeatureFlagBinding[]) =>
  createUnleashSyncable({
    ensureUnleashMcpRunning: async () => {},
    ...(flagBindings === undefined ? {} : { flagBindings }),
  });

const ev = (type: string, createdAt: string) => ({ type, createdAt });

function metaOf(db: Database, externalId: string): Record<string, unknown> {
  const row = rows(db).find((r) => r.external_id === externalId);
  return JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
}

async function connect(h: Harness): Promise<void> {
  await h.vault.set("unleash.api_url", h.base);
  await h.vault.set("unleash.token", "tok");
}

const eventPaths = (h: Harness) =>
  h.requests.filter((r) => r.path.startsWith("/api/admin/events/"));

describe("unleash-sync against a Bun.serve fake Admin API", () => {
  let h: Harness | undefined;
  afterEach(() => {
    h?.cleanup();
    h = undefined;
  });

  test("walks projects then features, with the bare token, and indexes definitions only", async () => {
    h = startHarness({
      projects: [
        { id: "web", name: "Web" },
        { id: "api", name: "API" },
      ],
      featuresByProject: {
        web: [feature("new_checkout"), feature("dark_mode", { stale: true })],
        api: [feature("rate_limit")],
      },
    });
    await h.vault.set("unleash.api_url", `${h.base}/`);
    await h.vault.set("unleash.token", "fake-unleash-token");
    const result = await syncable().sync(h.ctx, null);

    expect(result.itemsUpserted).toBe(3);
    expect(result.cursor?.startsWith("nimbus-unleash1:")).toBe(true);
    for (const r of h.requests) expect(r.auth).toBe("fake-unleash-token");
    expect(h.requests.map((r) => r.path)).toEqual([
      "/api/admin/projects",
      "/api/admin/projects/web/features",
      "/api/admin/projects/api/features",
    ]);
    const got = rows(h.db);
    expect(got.map((r) => r.external_id)).toEqual([
      "api:rate_limit",
      "web:dark_mode",
      "web:new_checkout",
    ]);
    const m = JSON.parse(got[2]?.metadata ?? "{}") as Record<string, unknown>;
    expect(m["project_name"]).toBe("Web");
    expect(m["tags"]).toEqual(["simple:checkout"]);
    expect(m["created_at"]).toBe(Date.parse("2026-01-02T03:04:05.000Z"));
    // Environment names are indexed (for cost why); per-environment state is a live read, never indexed.
    expect(m["environments"]).toEqual(["production"]);
    expect(JSON.stringify(m)).not.toContain("enabled");
    expect(got[2]?.url).toBe(`${h.base}/projects/web/features/new_checkout`);
    expect(JSON.parse(got[1]?.metadata ?? "{}")["stale"]).toBe(true);
  });

  test("a sub-path install with a trailing /api is kept and not doubled", async () => {
    h = startHarness(
      { projects: [{ id: "web", name: "Web" }], featuresByProject: { web: [] } },
      "/unleash",
    );
    await h.vault.set("unleash.api_url", `${h.base}/unleash/api`);
    await h.vault.set("unleash.token", "fake-unleash-token");
    await syncable().sync(h.ctx, null);
    expect(h.requests.map((r) => r.path)).toEqual([
      "/unleash/api/admin/projects",
      "/unleash/api/admin/projects/web/features",
    ]);
  });

  test("a project that fails is skipped; the others are indexed", async () => {
    h = startHarness({
      projects: [
        { id: "bad", name: "Bad" },
        { id: "web", name: "Web" },
      ],
      featuresByProject: { web: [feature("a")] },
      failProject: "bad",
    });
    await h.vault.set("unleash.api_url", h.base);
    await h.vault.set("unleash.token", "fake-unleash-token");
    const result = await syncable().sync(h.ctx, null);
    expect(result.itemsUpserted).toBe(1);
  });

  test("the features of one project are capped", async () => {
    const many = Array.from({ length: UNLEASH_MAX_FEATURES_PER_PROJECT + 5 }, (_, i) =>
      feature(`f${String(i)}`),
    );
    h = startHarness({ projects: [{ id: "web", name: "Web" }], featuresByProject: { web: many } });
    await h.vault.set("unleash.api_url", h.base);
    await h.vault.set("unleash.token", "fake-unleash-token");
    const result = await syncable().sync(h.ctx, null);
    expect(result.itemsUpserted).toBe(UNLEASH_MAX_FEATURES_PER_PROJECT);
  });

  test("an error on the project list upserts nothing and keeps a pass-1 cursor", async () => {
    h = startHarness({ projects: [], featuresByProject: {}, projectsStatus: 401 });
    await h.vault.set("unleash.api_url", h.base);
    await h.vault.set("unleash.token", "fake-unleash-token");
    const result = await syncable().sync(h.ctx, null);
    expect(result.itemsUpserted).toBe(0);
    expect(result.cursor?.startsWith("nimbus-unleash1:")).toBe(true);
  });

  test("no request without both the URL and the token, or with a URL the connector would refuse", async () => {
    h = startHarness({ projects: [], featuresByProject: {} });
    await h.vault.set("unleash.token", "fake-unleash-token");
    expect((await syncable().sync(h.ctx, "c")).cursor).toBe("c");
    // Plain http to a host that is not loopback: the token would travel in clear text.
    await h.vault.set("unleash.api_url", "http://unleash.example.com");
    expect((await syncable().sync(h.ctx, null)).itemsUpserted).toBe(0);
    expect(h.requests).toHaveLength(0);
  });

  test("fetches events only for bound flags and records the newest change event", async () => {
    h = startHarness({
      projects: [{ id: "web", name: "Web" }],
      featuresByProject: { web: [feature("checkout"), feature("search")] },
      eventsByFeature: {
        checkout: {
          version: 1,
          events: [
            ev("feature-environment-enabled", "2026-11-20T10:00:00Z"),
            ev("feature-favorited", "2026-11-29T00:00:00Z"),
            ev("feature-strategy-update", "2026-11-22T00:00:00Z"),
          ],
        },
      },
    });
    await connect(h);
    await syncable(() => [{ service: "unleash", project: "web", flag: "checkout" }]).sync(
      h.ctx,
      null,
    );
    expect(metaOf(h.db, "web:checkout")).toMatchObject({
      updated_at: Date.parse("2026-11-22T00:00:00Z"),
      environments: ["production"],
    });
    expect(metaOf(h.db, "web:search")["updated_at"]).toBeNull();
    // No request for the unbound flag.
    expect(eventPaths(h).map((r) => r.path)).toEqual(["/api/admin/events/checkout"]);
    for (const r of eventPaths(h)) expect(r.auth).toBe("tok");
  });

  test("a project binding fetches events for every flag in that project, none for other projects", async () => {
    h = startHarness({
      projects: [
        { id: "web", name: "Web" },
        { id: "api", name: "Api" },
      ],
      featuresByProject: { web: [feature("a"), feature("b")], api: [feature("c")] },
    });
    await connect(h);
    await syncable(() => [
      { service: "unleash", project: "web", flag: null },
      { service: "split", project: "api", flag: null },
      { service: "unleash", project: "web", flag: "a" },
    ]).sync(h.ctx, null);
    expect(eventPaths(h).map((r) => r.path)).toEqual([
      "/api/admin/events/a",
      "/api/admin/events/b",
    ]);
  });

  test("only non-change events, or a failing events call, leave updated_at null; others intact", async () => {
    h = startHarness({
      projects: [{ id: "web", name: "Web" }],
      featuresByProject: { web: [feature("quiet"), feature("broken"), feature("ok")] },
      eventsByFeature: {
        quiet: {
          version: 1,
          events: [
            ev("feature-favorited", "2026-11-20T00:00:00Z"),
            ev("feature-tagged", "2026-11-21T00:00:00Z"),
            ev("feature-potentially-stale-on", "2026-11-22T00:00:00Z"),
            ev("feature-updated", "not a date"),
          ],
        },
        broken: 500,
        ok: { version: 1, events: [ev("feature-archived", "2026-11-23T00:00:00Z")] },
      },
    });
    await connect(h);
    await syncable(() => [{ service: "unleash", project: "web", flag: null }]).sync(h.ctx, null);
    expect(metaOf(h.db, "web:quiet")["updated_at"]).toBeNull();
    expect(metaOf(h.db, "web:broken")["updated_at"]).toBeNull();
    expect(metaOf(h.db, "web:ok")["updated_at"]).toBe(Date.parse("2026-11-23T00:00:00Z"));
  });

  test("stops at UNLEASH_MAX_EVENT_LOOKUPS; flags past it send no request and stay null", async () => {
    const many = Array.from({ length: UNLEASH_MAX_EVENT_LOOKUPS + 1 }, (_, i) =>
      feature(`f${String(i).padStart(3, "0")}`),
    );
    const last = `f${String(UNLEASH_MAX_EVENT_LOOKUPS).padStart(3, "0")}`;
    h = startHarness({
      projects: [{ id: "web", name: "Web" }],
      featuresByProject: { web: many },
      eventsByFeature: {
        [last]: { version: 1, events: [ev("feature-updated", "2026-11-23T00:00:00Z")] },
      },
    });
    await connect(h);
    await syncable(() => [{ service: "unleash", project: "web", flag: null }]).sync(h.ctx, null);
    expect(eventPaths(h)).toHaveLength(UNLEASH_MAX_EVENT_LOOKUPS);
    expect(eventPaths(h).some((r) => r.path.endsWith(`/${last}`))).toBe(false);
    expect(metaOf(h.db, `web:${last}`)["updated_at"]).toBeNull();
  });

  test("no flagBindings, or bindings that throw, send no events request and still index", async () => {
    h = startHarness({
      projects: [{ id: "web", name: "Web" }],
      featuresByProject: { web: [feature("checkout")] },
    });
    await connect(h);
    expect((await syncable().sync(h.ctx, null)).itemsUpserted).toBe(1);
    const throwing = (): readonly FeatureFlagBinding[] => {
      throw new Error("malformed [ci.service.x]");
    };
    expect((await syncable(throwing).sync(h.ctx, null)).itemsUpserted).toBe(1);
    expect(eventPaths(h)).toHaveLength(0);
    expect(metaOf(h.db, "web:checkout")["updated_at"]).toBeNull();
  });

  test("registerFlagSyncables hands its flag bindings to the Unleash syncable", async () => {
    h = startHarness({
      projects: [{ id: "web", name: "Web" }],
      featuresByProject: { web: [feature("checkout")] },
    });
    await connect(h);
    const got: Syncable[] = [];
    registerFlagSyncables(
      { register: (s) => got.push(s) },
      async () => {},
      () => [{ service: "unleash", project: "web", flag: "checkout" }],
    );
    await got.find((s) => s.serviceId === "unleash")?.sync(h.ctx, null);
    expect(eventPaths(h).map((r) => r.path)).toEqual(["/api/admin/events/checkout"]);
  });

  test("a rejected events request leaves that flag null and indexing continues", async () => {
    h = startHarness({
      projects: [
        { id: "web", name: "Web" },
        { id: "api", name: "Api" },
      ],
      featuresByProject: { web: [feature("bad"), feature("good")], api: [feature("later")] },
      eventsByFeature: {
        good: { version: 1, events: [ev("feature-updated", "2026-11-23T00:00:00Z")] },
      },
    });
    await connect(h);
    const real = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/admin/events/bad")) return Promise.reject(new TypeError("down"));
      return real(input, init);
    }) as typeof fetch;
    try {
      const result = await syncable(() => [
        { service: "unleash", project: "web", flag: null },
      ]).sync(h.ctx, null);
      expect(result.itemsUpserted).toBe(3);
    } finally {
      globalThis.fetch = real;
    }
    expect(metaOf(h.db, "web:bad")["updated_at"]).toBeNull();
    expect(metaOf(h.db, "web:good")["updated_at"]).toBe(Date.parse("2026-11-23T00:00:00Z"));
  });
});
