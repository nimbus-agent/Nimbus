import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import pino from "pino";
import {
  createSplitSyncable,
  SPLIT_MAX_ENVIRONMENTS,
  SPLIT_MAX_PAGES_PER_WORKSPACE,
} from "../../../src/connectors/split-sync.ts";
import { LocalIndex } from "../../../src/index/local-index.ts";
import { ProviderRateLimiter } from "../../../src/sync/rate-limiter.ts";
import { buildSyncCapabilities } from "../../../src/sync/sync-capabilities.ts";
import type { SyncContext } from "../../../src/sync/types.ts";
import { createMockVault } from "../../../src/vault/mock.ts";
import { requestUrl } from "../../helpers/request-url.ts";

const ORIGINAL_FETCH = globalThis.fetch;
const dbs: Database[] = [];
afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  for (const d of dbs.splice(0)) d.close();
});

/** A definition body for one environment: its items, an HTTP status, or a raw body. */
type DefSource = unknown[] | number | { raw: unknown } | { items: unknown[]; totalCount: number };

type World = {
  envs: unknown;
  defs: Record<string, DefSource>;
  splits?: string[];
};

const on = (name: string, lastUpdateTime = 1) => ({
  name,
  lastUpdateTime,
  killed: false,
  rules: [],
  treatments: [{ name: "on" }, { name: "off" }],
  defaultRule: [{ treatment: "on", size: 100 }],
});

const targeted = (name: string) => ({ ...on(name), rules: [{ condition: {} }] });

function page(items: unknown[], url: URL, totalCount = items.length): Response {
  const offset = Number(url.searchParams.get("offset") ?? "0");
  const limit = Number(url.searchParams.get("limit") ?? "50");
  return Response.json({ objects: items.slice(offset, offset + limit), offset, limit, totalCount });
}

async function run(w: World): Promise<(name: string) => Record<string, unknown>> {
  const db = new Database(":memory:");
  dbs.push(db);
  LocalIndex.ensureSchema(db);
  const vault = createMockVault();
  await vault.set("split.api_key", "k");
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(requestUrl(input));
    const p = url.pathname.replace("/internal/api/v2", "");
    if (p === "/workspaces") return Response.json({ objects: [{ id: "ws1", name: "W" }] });
    if (p === "/environments/ws/ws1") return Response.json(w.envs);
    const def = /^\/splits\/ws\/ws1\/environments\/([^/]+)$/.exec(p);
    if (def !== null) {
      const src = w.defs[def[1] as string];
      if (src === undefined) return new Response("nf", { status: 404 });
      if (typeof src === "number") return new Response("error", { status: src });
      if (Array.isArray(src)) return page(src, url);
      if ("raw" in src) return Response.json(src.raw);
      return page(src.items, url, src.totalCount);
    }
    if (p === "/splits/ws/ws1") {
      return page(
        (w.splits ?? ["a", "b"]).map((name) => ({ id: `id-${name}`, name })),
        url,
      );
    }
    return new Response("nf", { status: 404 });
  }) as typeof fetch;
  const ctx = {
    ...buildSyncCapabilities({ vault, db, depth: "full" }, "split"),
    logger: pino({ level: "silent" }),
    rateLimiter: new ProviderRateLimiter({
      split: { requestsPerMinute: 600_000, burstSize: 10_000 },
    }),
    depth: "full",
  } as SyncContext;
  await createSplitSyncable({ ensureSplitMcpRunning: async () => {} }).sync(ctx, null);
  return (name) => {
    const row = db
      .query<{ metadata: string }, [string]>(
        "SELECT metadata FROM item WHERE service = 'split' AND external_id = ?",
      )
      .get(`ws1:${name}`);
    return JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
  };
}

const twoEnvs = {
  objects: [
    { id: "e1", name: "Production" },
    { id: "e2", name: "Staging" },
  ],
};

describe("Split per-environment rollout state (Phase 8 S2d)", () => {
  test("every environment read in full: a state per environment, keyed by name and id", async () => {
    const meta = await run({
      envs: twoEnvs,
      defs: { e1: [on("a"), on("b")], e2: [on("a"), targeted("b")] },
    });
    expect(meta("a")).toMatchObject({
      env_rollout: {
        "Production (e1)": { killed: false, single: "on" },
        "Staging (e2)": { killed: false, single: "on" },
      },
      env_rollout_complete: true,
    });
    expect(meta("b")).toMatchObject({
      env_rollout: { "Staging (e2)": { killed: false, single: null } },
      env_rollout_complete: true,
    });
  });

  test("more environments than the cap: incomplete for every split", async () => {
    const envs = Array.from({ length: SPLIT_MAX_ENVIRONMENTS + 1 }, (_, i) => ({
      id: `e${String(i)}`,
      name: `E${String(i)}`,
    }));
    const defs = Object.fromEntries(envs.map((e) => [e.id, [on("a")]]));
    expect((await run({ envs, defs }))("a")["env_rollout_complete"]).toBe(false);
  });

  test("a failing environment page: incomplete, and the change time still comes from the other", async () => {
    const meta = await run({ envs: twoEnvs, defs: { e1: [on("a", 7)], e2: 500 } });
    expect(meta("a")).toMatchObject({ env_rollout_complete: false, updated_at: 7 });
  });

  test("a definition body without objects is incomplete, not an empty environment", async () => {
    const meta = await run({ envs: twoEnvs, defs: { e1: [on("a")], e2: { raw: { data: [] } } } });
    expect(meta("a")["env_rollout_complete"]).toBe(false);
  });

  test("a split absent from one environment is incomplete; the others are not", async () => {
    const meta = await run({
      envs: twoEnvs,
      defs: { e1: [on("a"), on("c")], e2: [on("a")] },
      splits: ["a", "c"],
    });
    expect(meta("a")["env_rollout_complete"]).toBe(true);
    expect(meta("c")["env_rollout_complete"]).toBe(false);
  });

  test("two environments with one name keep two keys", async () => {
    const meta = await run({
      envs: {
        objects: [
          { id: "e1", name: "Prod" },
          { id: "e2", name: "Prod" },
        ],
      },
      defs: { e1: [on("a")], e2: [{ ...on("a"), killed: true }] },
    });
    expect(meta("a")["env_rollout"]).toEqual({
      "Prod (e1)": { killed: false, single: "on" },
      "Prod (e2)": { killed: true, single: null },
    });
  });

  test("the page cap, a short page under totalCount, and a truncated environment list are incomplete", async () => {
    const many = Array.from({ length: 50 * SPLIT_MAX_PAGES_PER_WORKSPACE + 1 }, (_, i) =>
      on(i === 0 ? "a" : `x${String(i)}`),
    );
    const capped = await run({ envs: { objects: [{ id: "e1", name: "P" }] }, defs: { e1: many } });
    expect(capped("a")["env_rollout_complete"]).toBe(false);
    const short = await run({
      envs: { objects: [{ id: "e1", name: "P" }] },
      defs: { e1: { items: [on("a")], totalCount: 5 } },
    });
    expect(short("a")["env_rollout_complete"]).toBe(false);
    const truncated = await run({
      envs: { objects: [{ id: "e1", name: "P" }], totalCount: 3 },
      defs: { e1: [on("a")] },
    });
    expect(truncated("a")["env_rollout_complete"]).toBe(false);
  });

  test("a split repeated within one environment with a disagreeing copy has no state there", async () => {
    const meta = await run({
      envs: { objects: [{ id: "e1", name: "P" }] },
      defs: { e1: [on("a"), targeted("a"), on("a")] },
    });
    expect(meta("a")).toMatchObject({ env_rollout: {}, env_rollout_complete: false });
  });

  test("agreeing duplicate copies keep their state; a nameless environment is keyed by its id", async () => {
    const meta = await run({ envs: [{ id: "e1" }], defs: { e1: [on("a"), on("a")] } });
    expect(meta("a")).toMatchObject({
      env_rollout: { "e1 (e1)": { killed: false, single: "on" } },
      env_rollout_complete: true,
    });
  });

  test("an unreadable totalCount on a definition page is incomplete", async () => {
    for (const totalCount of ["5", -1]) {
      const meta = await run({
        envs: { objects: [{ id: "e1", name: "P" }] },
        defs: { e1: { raw: { objects: [on("a")], totalCount } } },
      });
      expect(meta("a")["env_rollout_complete"]).toBe(false);
    }
  });

  test("a definition with no readable change time gives no state there", async () => {
    const { lastUpdateTime: _drop, ...noTime } = on("a");
    const meta = await run({
      envs: twoEnvs,
      defs: { e1: [noTime], e2: [on("a", 5)] },
      splits: ["a"],
    });
    expect(meta("a")).toMatchObject({ env_rollout_complete: false, updated_at: 5 });
  });
});
