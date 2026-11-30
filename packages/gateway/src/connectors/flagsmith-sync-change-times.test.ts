import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import type { SyncContext } from "../sync/types.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  type SyncTestFetchParams,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import {
  createFlagsmithSyncable,
  FLAGSMITH_MAX_ENVIRONMENTS,
  FLAGSMITH_MAX_STATE_PAGES_PER_ENVIRONMENT,
} from "./flagsmith-sync.ts";

const VAULT = createStubVault({ "flagsmith.token": "test-tok" });
const API = "https://api.flagsmith.com/api/v1";

type Route = (url: URL) => Response | undefined;

/** A fake Flagsmith API: project 7, its features, and per-test environment routes. */
function serve(routes: Route, requests: string[]): void {
  globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
    const url = new URL(urlFromFetchInput(input));
    requests.push(`${url.pathname}${url.search}`);
    const hit = routes(url);
    if (hit !== undefined) return hit;
    if (url.pathname === "/api/v1/projects/") return Response.json([{ id: 7, name: "P" }]);
    if (url.pathname === "/api/v1/projects/7/tags/") return Response.json([]);
    if (url.pathname === "/api/v1/projects/7/features/") {
      return Response.json({
        results: [
          { id: 11, name: "checkout" },
          { id: 12, name: "search" },
        ],
        next: null,
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

function envList(...envs: { api_key: string; name: string }[]): Response {
  return Response.json({ results: envs, next: null });
}

function metaOf(db: Database, externalId: string): Record<string, unknown> {
  const row = db
    .query<{ metadata: string }, [string]>(
      "SELECT metadata FROM item WHERE service = 'flagsmith' AND external_id = ?",
    )
    .get(externalId);
  return JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
}

async function run(db: Database, logged: string[] = []): Promise<number> {
  const sync = createFlagsmithSyncable({ ensureFlagsmithMcpRunning: async () => {} });
  // Flagsmith's real limit (60 a minute, burst 10) would make the page-cap tests wait minutes.
  const rateLimiter = new ProviderRateLimiter({
    flagsmith: { requestsPerMinute: 600_000, burstSize: 10_000 },
  });
  const record = (o: unknown, m?: unknown) => {
    logged.push(JSON.stringify([o, m]));
  };
  const logger = { warn: record, info: record, error: record, debug: record };
  const ctx = {
    ...syncTestContext(db, VAULT, "flagsmith"),
    rateLimiter,
    logger: logger as unknown as SyncContext["logger"],
  };
  return (await sync.sync(ctx, null)).itemsUpserted;
}

describeWithFetchRestore("flagsmith-sync change times", () => {
  test("a failing feature-state page never logs or stores the environment key", async () => {
    const db = createMemoryIndexDb();
    const logged: string[] = [];
    serve((u) => {
      if (u.pathname === "/api/v1/environments/") {
        return Response.json({
          results: [
            { api_key: "SECRETENVKEY1", name: "Dev" },
            { api_key: "SECRETENVKEY2", name: "Prod" },
            { api_key: "SECRETENVKEY3" },
          ],
          next: null,
        });
      }
      if (u.pathname === "/api/v1/environments/SECRETENVKEY2/featurestates/") {
        return Response.json({
          results: [{ feature: 11, updated_at: "2026-11-20T10:00:00Z" }],
          next: null,
        });
      }
      if (u.pathname.includes("/featurestates/")) return new Response("gone", { status: 410 });
      return undefined;
    }, []);
    await run(db, logged);
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join("\n")).not.toContain("SECRETENVKEY");
    // An environment with no name is skipped, so its key is never stored as a name either.
    const all = JSON.stringify(
      db.query<{ metadata: string }, []>("SELECT metadata FROM item").all(),
    );
    expect(all).not.toContain("SECRETENVKEY");
    // One environment failing does not lose the time another gave.
    expect(metaOf(db, "7:checkout")).toMatchObject({
      updated_at: Date.parse("2026-11-20T10:00:00Z"),
      environments: ["Prod"],
    });
    db.close();
  });

  test("an environment list that never ends is read for at most a bounded number of pages", async () => {
    const db = createMemoryIndexDb();
    const requests: string[] = [];
    serve(
      (u) =>
        u.pathname === "/api/v1/environments/"
          ? Response.json({ results: [{ name: "no key" }], next: `${API}/environments/?page=x` })
          : undefined,
      requests,
    );
    await run(db);
    const pages = requests.filter((r) => r.startsWith("/api/v1/environments/?"));
    expect(pages.length).toBeLessThanOrEqual(FLAGSMITH_MAX_STATE_PAGES_PER_ENVIRONMENT);
    db.close();
  });

  test("records the latest feature-state updated_at per feature across environments", async () => {
    const db = createMemoryIndexDb();
    const requests: string[] = [];
    serve((u) => {
      if (u.pathname === "/api/v1/environments/" && u.searchParams.get("project") === "7") {
        return envList(
          { api_key: "k1", name: "Production" },
          { api_key: "k2", name: "Development" },
        );
      }
      if (u.pathname === "/api/v1/environments/k1/featurestates/") {
        if (u.searchParams.get("page") === "2") {
          return Response.json({
            results: [{ feature: 12, updated_at: "2026-11-21T00:00:00Z" }],
            next: null,
          });
        }
        return Response.json({
          results: [{ feature: 11, updated_at: "2026-11-20T10:00:00Z" }],
          next: `${API}/environments/k1/featurestates/?page=2`,
        });
      }
      if (u.pathname === "/api/v1/environments/k2/featurestates/") {
        return Response.json({
          results: [{ feature: 11, updated_at: "2026-11-25T08:00:00Z" }],
          next: null,
        });
      }
      return undefined;
    }, requests);

    expect(await run(db)).toBe(2);
    expect(metaOf(db, "7:checkout")).toMatchObject({
      updated_at: Date.parse("2026-11-25T08:00:00Z"),
      environments: ["Development", "Production"],
    });
    expect(metaOf(db, "7:search")).toMatchObject({
      updated_at: Date.parse("2026-11-21T00:00:00Z"),
      environments: ["Production"],
    });
    db.close();
  });

  test("a refused feature-state list (404) leaves updated_at null and still indexes the feature", async () => {
    const db = createMemoryIndexDb();
    serve(
      (u) =>
        u.pathname === "/api/v1/environments/"
          ? envList({ api_key: "k1", name: "Production" })
          : undefined,
      [],
    );
    expect(await run(db)).toBe(2);
    expect(metaOf(db, "7:checkout")).toMatchObject({ updated_at: null, environments: [] });
    db.close();
  });

  test("stops at FLAGSMITH_MAX_STATE_PAGES_PER_ENVIRONMENT pages", async () => {
    const db = createMemoryIndexDb();
    const requests: string[] = [];
    serve((u) => {
      if (u.pathname === "/api/v1/environments/") return envList({ api_key: "k1", name: "Prod" });
      if (u.pathname === "/api/v1/environments/k1/featurestates/") {
        return Response.json({
          results: [{ feature: 11, updated_at: "2026-11-20T10:00:00Z" }],
          next: `${API}/environments/k1/featurestates/?page=999`,
        });
      }
      return undefined;
    }, requests);
    await run(db);
    const pages = requests.filter((r) => r.startsWith("/api/v1/environments/k1/featurestates/"));
    expect(pages).toHaveLength(FLAGSMITH_MAX_STATE_PAGES_PER_ENVIRONMENT);
    db.close();
  });

  test("environments past FLAGSMITH_MAX_ENVIRONMENTS are not read", async () => {
    const db = createMemoryIndexDb();
    const requests: string[] = [];
    const envs = Array.from({ length: FLAGSMITH_MAX_ENVIRONMENTS + 1 }, (_, i) => ({
      api_key: `k${String(i)}`,
      name: `E${String(i)}`,
    }));
    serve((u) => (u.pathname === "/api/v1/environments/" ? envList(...envs) : undefined), requests);
    await run(db);
    const read = requests.filter((r) => r.includes("/featurestates/"));
    expect(read).toHaveLength(FLAGSMITH_MAX_ENVIRONMENTS);
    expect(read.some((r) => r.includes(`/k${String(FLAGSMITH_MAX_ENVIRONMENTS)}/`))).toBe(false);
    db.close();
  });

  test("a state with a non-numeric feature, an unparseable time, or an override is ignored", async () => {
    const db = createMemoryIndexDb();
    serve((u) => {
      if (u.pathname === "/api/v1/environments/") return envList({ api_key: "k1", name: "Prod" });
      if (u.pathname === "/api/v1/environments/k1/featurestates/") {
        return Response.json({
          results: [
            { feature: "11", updated_at: "2026-11-20T10:00:00Z" },
            { feature: 11, updated_at: "not a date" },
            { feature: 12, updated_at: "2026-11-29T00:00:00Z", identity: 5 },
            { feature: 12, updated_at: "2026-11-28T00:00:00Z", feature_segment: 3 },
          ],
          next: null,
        });
      }
      return undefined;
    }, []);
    await run(db);
    expect(metaOf(db, "7:checkout")).toMatchObject({ updated_at: null, environments: ["Prod"] });
    expect(metaOf(db, "7:search")).toMatchObject({ updated_at: null, environments: [] });
    db.close();
  });

  test("a rejected change-time request never stops feature indexing", async () => {
    for (const reject of ["/api/v1/environments/", "/featurestates/"]) {
      const db = createMemoryIndexDb();
      const inner: Route = (u) => {
        if (u.pathname === "/api/v1/environments/") return envList({ api_key: "k1", name: "P" });
        return undefined;
      };
      serve(inner, []);
      const served = globalThis.fetch;
      globalThis.fetch = (async (input: SyncTestFetchParams[0]) => {
        if (urlFromFetchInput(input).includes(reject)) throw new TypeError("network down");
        return served(input);
      }) as typeof fetch;
      expect(await run(db)).toBe(2);
      db.close();
    }
  });
});
