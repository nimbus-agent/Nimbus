import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import pino from "pino";
import {
  createSplitSyncable,
  SPLIT_MAX_ENVIRONMENTS,
  SPLIT_MAX_PAGES_PER_WORKSPACE,
  SPLIT_MAX_WORKSPACES,
} from "../../../src/connectors/split-sync.ts";
import { LocalIndex } from "../../../src/index/local-index.ts";
import { ProviderRateLimiter } from "../../../src/sync/rate-limiter.ts";
import { buildSyncCapabilities } from "../../../src/sync/sync-capabilities.ts";
import type { SyncContext } from "../../../src/sync/types.ts";
import { createMockVault } from "../../../src/vault/mock.ts";
import { requestUrl } from "../../helpers/request-url.ts";

interface RecordedReq {
  path: string;
  auth: string | null;
  search: URLSearchParams;
}

interface FakeConfig {
  workspaces: unknown[];
  splitsByWorkspace: Record<string, unknown[]>;
  /** Report a totalCount (the default) or leave it out. */
  withTotal?: boolean;
  workspacesStatus?: number;
  /** Answer the workspace list with exactly this body text (malformed or non-JSON replies). */
  workspacesRaw?: string;
  /** Answer a workspace's split pages with this HTTP status. */
  splitsStatusFor?: Record<string, number>;
  /** `GET /environments/ws/{ws}` bodies by workspace id (absent: 404). */
  environmentsByWorkspace?: Record<string, unknown>;
  /** Per-environment definitions by `<ws>/<envId>`; a number answers with that HTTP status. */
  definitionsByEnv?: Record<string, unknown[] | number>;
  /** Requests whose path matches are rejected (a network failure), never answered. */
  rejectPath?: RegExp;
}

interface Harness {
  vault: ReturnType<typeof createMockVault>;
  db: Database;
  ctx: SyncContext;
  requests: RecordedReq[];
  cleanup: () => void;
}

function startHarness(config: FakeConfig): Harness {
  const requests: RecordedReq[] = [];
  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    port: 0,
    fetch: (req) => {
      const u = new URL(req.url);
      requests.push({
        path: u.pathname,
        auth: req.headers.get("authorization"),
        search: u.searchParams,
      });
      if (u.pathname === "/internal/api/v2/workspaces") {
        if (config.workspacesStatus !== undefined) {
          return new Response("error", { status: config.workspacesStatus });
        }
        if (config.workspacesRaw !== undefined) {
          return new Response(config.workspacesRaw, {
            headers: { "content-type": "application/json" },
          });
        }
        // As the v2 API: `limit` defaults to 20 when the request names none.
        const limit = Number(u.searchParams.get("limit") ?? "20");
        return Response.json({
          objects: config.workspaces.slice(0, limit),
          offset: 0,
          limit,
          totalCount: config.workspaces.length,
        });
      }
      const envList = /^\/internal\/api\/v2\/environments\/ws\/([^/]+)$/.exec(u.pathname);
      if (envList !== null) {
        const body = config.environmentsByWorkspace?.[decodeURIComponent(envList[1] ?? "")];
        return body === undefined ? new Response("nf", { status: 404 }) : Response.json(body);
      }
      const defs = /^\/internal\/api\/v2\/splits\/ws\/([^/]+)\/environments\/([^/]+)$/.exec(
        u.pathname,
      );
      if (defs !== null) {
        const key = `${decodeURIComponent(defs[1] ?? "")}/${decodeURIComponent(defs[2] ?? "")}`;
        const all = config.definitionsByEnv?.[key];
        if (all === undefined) return new Response("nf", { status: 404 });
        if (typeof all === "number") return new Response("error", { status: all });
        const offset = Number(u.searchParams.get("offset") ?? "0");
        const limit = Number(u.searchParams.get("limit") ?? "20");
        return Response.json({
          objects: all.slice(offset, offset + limit),
          offset,
          limit,
          totalCount: all.length,
        });
      }
      const m = /^\/internal\/api\/v2\/splits\/ws\/([^/]+)$/.exec(u.pathname);
      if (m !== null) {
        const wsId = decodeURIComponent(m[1] ?? "");
        const status = config.splitsStatusFor?.[wsId];
        if (status !== undefined) return new Response("error", { status });
        const all = config.splitsByWorkspace[wsId] ?? [];
        const offset = Number(u.searchParams.get("offset") ?? "0");
        const limit = Number(u.searchParams.get("limit") ?? "50");
        return Response.json({
          objects: all.slice(offset, offset + limit),
          offset,
          limit,
          ...(config.withTotal === false ? {} : { totalCount: all.length }),
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const vault = createMockVault();
  const originalFetch = globalThis.fetch;
  const fakeBase = `http://${server.hostname}:${String(server.port)}`;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = requestUrl(input);
    if (config.rejectPath?.test(new URL(url).pathname) === true) {
      return Promise.reject(new TypeError("network down"));
    }
    return originalFetch(url.replace("https://api.split.io", fakeBase), init);
  }) as typeof fetch;
  return {
    vault,
    db,
    requests,
    cleanup: () => {
      globalThis.fetch = originalFetch;
      server.stop(true);
      db.close();
    },
    ctx: {
      ...buildSyncCapabilities({ vault, db, depth: "full" }, "split"),
      logger: pino({ level: "silent" }),
      rateLimiter: new ProviderRateLimiter({
        split: { requestsPerMinute: 600_000, burstSize: 10_000 },
      }),
      // The scheduler always sets the run's depth (as `createConnectorSyncFixture` does).
      depth: "full",
    } as SyncContext,
  };
}

function split(name: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `id-${name}`,
    name,
    description: `Split ${name}`,
    trafficType: { id: "tt", name: "user" },
    creationTime: 1_700_000_000_000,
    rolloutStatus: { id: "rs", name: "Ramping" },
    tags: [{ name: "checkout" }, { name: "beta" }],
    ...over,
  };
}

function metaOf(h: Harness, externalId: string): Record<string, unknown> {
  const row = h.db
    .query<{ metadata: string }, [string]>(
      "SELECT metadata FROM item WHERE service = 'split' AND external_id = ?",
    )
    .get(externalId);
  return JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
}

const syncable = () => createSplitSyncable({ ensureSplitMcpRunning: async () => {} });

describe("split-sync against a Bun.serve fake Admin API", () => {
  let h: Harness | undefined;
  afterEach(() => {
    h?.cleanup();
    h = undefined;
  });

  test("walks workspaces then pages of splits with Bearer auth, indexing definitions only", async () => {
    h = startHarness({
      workspaces: [{ id: "ws-1", name: "Default" }],
      splitsByWorkspace: { "ws-1": [split("new_checkout"), split("dark_mode")] },
    });
    await h.vault.set("split.api_key", "fake-split-key");
    const result = await syncable().sync(h.ctx, null);

    expect(result.itemsUpserted).toBe(2);
    expect(result.cursor?.startsWith("nimbus-split1:")).toBe(true);
    for (const r of h.requests) expect(r.auth).toBe("Bearer fake-split-key");
    const got = h.db
      .query<{ external_id: string; metadata: string }, []>(
        "SELECT external_id, metadata FROM item WHERE service = 'split' ORDER BY external_id",
      )
      .all();
    expect(got.map((r) => r.external_id)).toEqual(["ws-1:dark_mode", "ws-1:new_checkout"]);
    const m = JSON.parse(got[1]?.metadata ?? "{}") as Record<string, unknown>;
    expect(m["workspace_name"]).toBe("Default");
    expect(m["traffic_type"]).toBe("user");
    expect(m["rollout_status"]).toBe("Ramping");
    expect(m["tags"]).toEqual(["beta", "checkout"]);
    expect(m["created_at"]).toBe(1_700_000_000_000);
    expect(m["killed"]).toBeUndefined();
  });

  test("asks for up to the workspace cap, so a 21st workspace is synced (the API defaults to 20)", async () => {
    const workspaces = Array.from({ length: 21 }, (_, i) => ({
      id: `ws-${String(i)}`,
      name: `W${String(i)}`,
    }));
    h = startHarness({
      workspaces,
      splitsByWorkspace: { "ws-20": [split("last")] },
    });
    await h.vault.set("split.api_key", "fake-split-key");
    expect((await syncable().sync(h.ctx, null)).itemsUpserted).toBe(1);
    const list = h.requests.find((r) => r.path === "/internal/api/v2/workspaces");
    expect(list?.search.get("limit")).toBe(String(SPLIT_MAX_WORKSPACES));
  });

  test("pages by offset until the total, and stops at the page cap", async () => {
    const many = Array.from({ length: 120 }, (_, i) => split(`s${String(i)}`));
    h = startHarness({
      workspaces: [{ id: "ws-1", name: "W" }],
      splitsByWorkspace: { "ws-1": many },
    });
    await h.vault.set("split.api_key", "fake-split-key");
    expect((await syncable().sync(h.ctx, null)).itemsUpserted).toBe(120);
    const pages = h.requests.filter((r) => r.path.startsWith("/internal/api/v2/splits/"));
    expect(pages.map((r) => r.search.get("offset"))).toEqual(["0", "50", "100"]);

    h.cleanup();
    const huge = Array.from({ length: 50 * (SPLIT_MAX_PAGES_PER_WORKSPACE + 1) }, (_, i) =>
      split(`s${String(i)}`),
    );
    h = startHarness({
      workspaces: [{ id: "ws-1", name: "W" }],
      splitsByWorkspace: { "ws-1": huge },
      withTotal: false,
    });
    await h.vault.set("split.api_key", "fake-split-key");
    expect((await syncable().sync(h.ctx, null)).itemsUpserted).toBe(
      50 * SPLIT_MAX_PAGES_PER_WORKSPACE,
    );
  });

  test("skips malformed workspace entries, names a workspace by its id when it has no name, and caps the list", async () => {
    const extra = Array.from({ length: SPLIT_MAX_WORKSPACES + 5 }, (_, i) => ({
      id: `cap-${String(i)}`,
      name: `C${String(i)}`,
    }));
    // The fake honours `limit`, so a raw body hands over the whole list to show the sync's own cap.
    const body = { objects: [null, "x", {}, { id: "" }, { id: "ws-a" }, ...extra] };
    h = startHarness({
      workspaces: [],
      workspacesRaw: JSON.stringify(body),
      splitsByWorkspace: {
        "ws-a": [split("a")],
        [`cap-${String(SPLIT_MAX_WORKSPACES)}`]: [split("over")],
      },
    });
    await h.vault.set("split.api_key", "fake-split-key");
    expect((await syncable().sync(h.ctx, null)).itemsUpserted).toBe(1);
    const synced = new Set(
      h.requests
        .filter((r) => r.path.startsWith("/internal/api/v2/splits/ws/"))
        .map((r) => r.path.slice("/internal/api/v2/splits/ws/".length)),
    );
    expect(synced.size).toBe(SPLIT_MAX_WORKSPACES);
    expect(synced.has("ws-a")).toBe(true);
    expect(synced.has(`cap-${String(SPLIT_MAX_WORKSPACES)}`)).toBe(false);
    const meta = h.db
      .query<{ metadata: string }, []>("SELECT metadata FROM item WHERE service = 'split'")
      .all()
      .map((r) => JSON.parse(r.metadata) as Record<string, unknown>);
    expect(meta[0]?.["workspace_name"]).toBe("ws-a");
  });

  test("a workspace list that is not JSON fails the run and asks for no splits", async () => {
    h = startHarness({
      workspaces: [],
      workspacesRaw: "<html>not json</html>",
      splitsByWorkspace: {},
    });
    await h.vault.set("split.api_key", "fake-split-key");
    await expect(syncable().sync(h.ctx, null)).rejects.toThrow(
      "split workspaces: the answer was not JSON",
    );
    expect(h.requests.some((r) => r.path.startsWith("/internal/api/v2/splits/"))).toBe(false);
  });

  test("a workspace list with no objects upserts nothing and asks for no splits", async () => {
    h = startHarness({
      workspaces: [],
      workspacesRaw: JSON.stringify({ items: [] }),
      splitsByWorkspace: {},
    });
    await h.vault.set("split.api_key", "fake-split-key");
    const result = await syncable().sync(h.ctx, null);
    expect(result.itemsUpserted).toBe(0);
    expect(result.cursor?.startsWith("nimbus-split1:")).toBe(true);
    expect(h.requests.some((r) => r.path.startsWith("/internal/api/v2/splits/"))).toBe(false);
  });

  test("a failing split page stops that workspace only; the next one is still synced", async () => {
    h = startHarness({
      workspaces: [
        { id: "ws-bad", name: "Bad" },
        { id: "ws-ok", name: "Ok" },
      ],
      splitsByWorkspace: { "ws-ok": [split("fine")] },
      splitsStatusFor: { "ws-bad": 500 },
    });
    await h.vault.set("split.api_key", "fake-split-key");
    expect((await syncable().sync(h.ctx, null)).itemsUpserted).toBe(1);
    const bad = h.requests.filter((r) => r.path.endsWith("/splits/ws/ws-bad"));
    expect(bad).toHaveLength(1);
  });

  test("an error on the workspace list upserts nothing; no key sends no request", async () => {
    h = startHarness({ workspaces: [], splitsByWorkspace: {}, workspacesStatus: 401 });
    expect((await syncable().sync(h.ctx, "c")).cursor).toBe("c");
    expect(h.requests).toHaveLength(0);
    await h.vault.set("split.api_key", "fake-split-key");
    await expect(syncable().sync(h.ctx, null)).rejects.toThrow(
      "split workspaces: HTTP 401, sign in again",
    );
  });
  test("reads each environment's definitions and records the latest lastUpdateTime per split", async () => {
    h = startHarness({
      workspaces: [{ id: "ws1", name: "W" }],
      splitsByWorkspace: { ws1: [split("checkout"), split("idle")] },
      environmentsByWorkspace: {
        ws1: [
          { id: "e1", name: "Production" },
          { id: "e2", name: "Staging" },
        ],
      },
      definitionsByEnv: {
        "ws1/e1": [{ name: "checkout", lastUpdateTime: 1000 }],
        "ws1/e2": [{ name: "checkout", lastUpdateTime: 3000 }],
      },
    });
    await h.vault.set("split.api_key", "fake-split-key");
    expect((await syncable().sync(h.ctx, null)).itemsUpserted).toBe(2);
    for (const r of h.requests) expect(r.auth).toBe("Bearer fake-split-key");
    const defPage = h.requests.find((r) => r.path.endsWith("/environments/e1"));
    expect(defPage?.search.get("limit")).toBe("50");
    expect(metaOf(h, "ws1:checkout")).toMatchObject({
      updated_at: 3000,
      environments: ["Production", "Staging"],
    });
    // A split with no definition in any environment has no recorded change time.
    expect(metaOf(h, "ws1:idle")).toMatchObject({ updated_at: null, environments: [] });
  });

  test("a failing environment list leaves updated_at null and still indexes the split", async () => {
    h = startHarness({
      workspaces: [{ id: "ws1", name: "W" }],
      splitsByWorkspace: { ws1: [split("checkout")] },
    });
    await h.vault.set("split.api_key", "fake-split-key");
    expect((await syncable().sync(h.ctx, null)).itemsUpserted).toBe(1);
    expect(metaOf(h, "ws1:checkout")).toMatchObject({ updated_at: null, environments: [] });
  });

  test("a failing environment page keeps the times other environments gave", async () => {
    h = startHarness({
      workspaces: [{ id: "ws1", name: "W" }],
      splitsByWorkspace: { ws1: [split("checkout")] },
      environmentsByWorkspace: { ws1: { objects: [{ id: "e1", name: "Prod" }, { id: "e2" }] } },
      definitionsByEnv: { "ws1/e1": 500, "ws1/e2": [{ name: "checkout", lastUpdateTime: 7 }] },
    });
    await h.vault.set("split.api_key", "fake-split-key");
    await syncable().sync(h.ctx, null);
    // An environment with no name is named by its id.
    expect(metaOf(h, "ws1:checkout")).toMatchObject({ updated_at: 7, environments: ["e2"] });
  });

  test("environments past SPLIT_MAX_ENVIRONMENTS are not read; a non-numeric time is ignored", async () => {
    const envs = Array.from({ length: SPLIT_MAX_ENVIRONMENTS + 1 }, (_, i) => ({
      id: `e${String(i)}`,
      name: `E${String(i)}`,
    }));
    h = startHarness({
      workspaces: [{ id: "ws1", name: "W" }],
      splitsByWorkspace: { ws1: [split("checkout")] },
      environmentsByWorkspace: { ws1: envs },
      definitionsByEnv: {
        "ws1/e0": [{ name: "checkout", lastUpdateTime: "soon" }],
        [`ws1/e${String(SPLIT_MAX_ENVIRONMENTS)}`]: [{ name: "checkout", lastUpdateTime: 9 }],
      },
    });
    await h.vault.set("split.api_key", "fake-split-key");
    await syncable().sync(h.ctx, null);
    const read = h.requests.filter((r) => /\/environments\/e\d+$/.test(r.path));
    expect(read).toHaveLength(SPLIT_MAX_ENVIRONMENTS);
    expect(metaOf(h, "ws1:checkout")).toMatchObject({ updated_at: null, environments: ["E0"] });
  });

  test("a rejected change-time request never stops split indexing", async () => {
    for (const rejectPath of [/\/environments\/ws\//, /\/environments\/e1$/]) {
      h?.cleanup();
      h = startHarness({
        workspaces: [
          { id: "ws1", name: "W" },
          { id: "ws2", name: "V" },
        ],
        splitsByWorkspace: { ws1: [split("checkout")], ws2: [split("later")] },
        environmentsByWorkspace: {
          ws1: [
            { id: "e1", name: "P" },
            { id: "e2", name: "S" },
          ],
        },
        definitionsByEnv: { "ws1/e2": [{ name: "checkout", lastUpdateTime: 5 }] },
        rejectPath,
      });
      await h.vault.set("split.api_key", "fake-split-key");
      expect((await syncable().sync(h.ctx, null)).itemsUpserted).toBe(2);
    }
    // The last run rejected only e1: e2's time still counts.
    expect(metaOf(h as Harness, "ws1:checkout")).toMatchObject({
      updated_at: 5,
      environments: ["S"],
    });
  });
});
