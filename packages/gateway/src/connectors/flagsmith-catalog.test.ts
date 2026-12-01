import { afterEach, expect, test } from "bun:test";

import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { createFlagsmithSyncable } from "./flagsmith-sync.ts";

// Every test here replaces globalThis.fetch; restore it so later files in the same process
// (the HTTP-server tests) reach real local servers, not this fake.
const ORIGINAL_FETCH = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

type Env = { id: number; name: string; api_key: string; description?: string };
type World = {
  envs: Env[] | Record<string, unknown> | "fail";
  /** Per environment key: the default feature states, or a raw body. */
  states: Record<string, unknown>;
  segments: unknown[] | "fail";
};

function env(id: number, name: string): Env {
  return { id, name, api_key: `key-${String(id)}`, description: `${name} env` };
}

function state(feature: number, enabled: boolean) {
  return {
    feature,
    enabled,
    updated_at: "2026-01-01T00:00:00Z",
    identity: null,
    feature_segment: null,
  };
}

function setup() {
  const db = createMemoryIndexDb();
  const base = syncTestContext(db, createStubVault({ "flagsmith.token": "tok" }), "flagsmith");
  const ctx = {
    ...base,
    rateLimiter: { ...base.rateLimiter, acquire: async () => {} },
  } as unknown as typeof base;
  const urls: string[] = [];
  const serve = (w: World) => {
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = new URL(urlFromFetchInput(input));
      urls.push(url.toString());
      const p = url.pathname;
      if (p === "/api/v1/projects/") return json([{ id: 1, name: "Shop" }]);
      if (p === "/api/v1/projects/1/tags/") return json([]);
      if (p === "/api/v1/projects/1/features/") {
        return json({ results: [{ id: 10, name: "new_checkout", type: "STANDARD" }], next: null });
      }
      if (p === "/api/v1/environments/") {
        return w.envs === "fail" ? json({}, 500) : json(w.envs);
      }
      const st = /^\/api\/v1\/environments\/([^/]+)\/featurestates\/$/.exec(p);
      if (st !== null) {
        const body = w.states[st[1] as string];
        return json(body === undefined ? { results: [], next: null } : body);
      }
      if (p === "/api/v1/projects/1/segments/") {
        return w.segments === "fail"
          ? json({}, 500)
          : json({ results: w.segments, next: null, count: w.segments.length });
      }
      return json({}, 404);
    }) as typeof fetch;
  };
  const sync = () =>
    createFlagsmithSyncable({ ensureFlagsmithMcpRunning: async () => {}, catalog: true }).sync(
      ctx,
      null,
    );
  const rows = (type: string) =>
    (
      db
        .query(
          "SELECT external_id, metadata, title FROM item WHERE service = 'flagsmith' AND type = ? ORDER BY 1",
        )
        .all(type) as { external_id: string; metadata: string }[]
    ).map((r) => ({ id: r.external_id, meta: JSON.parse(r.metadata) as Record<string, unknown> }));
  const raw = () =>
    JSON.stringify(db.query("SELECT * FROM item WHERE service = 'flagsmith'").all());
  return { serve, sync, rows, raw, urls };
}

const twoEnvs = [env(5, "Production"), env(6, "Staging")];
const onBoth = {
  "key-5": { results: [state(10, true)], next: null },
  "key-6": { results: [state(10, true)], next: null },
};

describeWithFetchRestore("Flagsmith catalog pass (Phase 8 S2b)", () => {
  test("environments are items keyed by id, and no api_key is stored anywhere", async () => {
    const s = setup();
    s.serve({ envs: twoEnvs, states: onBoth, segments: [] });
    await s.sync();
    expect(s.rows("environment")).toEqual([
      {
        id: "1:5",
        meta: {
          id: 5,
          name: "Production",
          description: "Production env",
          project_id: 1,
          project_name: "Shop",
        },
      },
      {
        id: "1:6",
        meta: {
          id: 6,
          name: "Staging",
          description: "Staging env",
          project_id: 1,
          project_name: "Shop",
        },
      },
    ]);
    expect(s.raw()).not.toContain("key-5");
  });

  test("project segments only, and a vanished segment is pruned after a complete read", async () => {
    const s = setup();
    s.serve({
      envs: twoEnvs,
      states: onBoth,
      segments: [
        { id: 7, name: "beta", rules: [{}], created_at: "2026-01-01T00:00:00Z" },
        { id: 8, name: "vip", rules: [] },
      ],
    });
    await s.sync();
    expect(
      s.urls.some((u) => u.includes("/segments/") && u.includes("include_feature_specific=false")),
    ).toBe(true);
    expect(s.rows("segment").map((r) => r.id)).toEqual(["1:7", "1:8"]);
    expect(s.rows("segment")[0]?.meta).toMatchObject({
      id: 7,
      name: "beta",
      project_id: 1,
      rule_count: 1,
    });
    s.serve({ envs: twoEnvs, states: onBoth, segments: [{ id: 8, name: "vip", rules: [] }] });
    await s.sync();
    expect(s.rows("segment").map((r) => r.id)).toEqual(["1:8"]);
  });

  test("a failed segments read keeps the flags and the previous segments", async () => {
    const s = setup();
    s.serve({ envs: twoEnvs, states: onBoth, segments: [{ id: 7, name: "beta", rules: [] }] });
    await s.sync();
    s.serve({ envs: twoEnvs, states: onBoth, segments: "fail" });
    await s.sync();
    expect(s.rows("segment").map((r) => r.id)).toEqual(["1:7"]);
    expect(s.rows("feature_flag")).toHaveLength(1);
  });

  test("a failed or capped environments read prunes no environment", async () => {
    const eleven = Array.from({ length: 11 }, (_, i) => env(20 + i, `E${String(i)}`));
    for (const next of ["fail", eleven] as const) {
      const s = setup();
      s.serve({ envs: twoEnvs, states: onBoth, segments: [] });
      await s.sync();
      s.serve({ envs: next, states: {}, segments: [] });
      await s.sync();
      const ids = s.rows("environment").map((r) => r.id);
      expect(ids).toContain("1:5");
      expect(ids).toContain("1:6");
    }
  });

  test("env_states: one boolean per environment when every environment was read in full", async () => {
    const s = setup();
    s.serve({
      envs: twoEnvs,
      states: { "key-5": { results: [state(10, true)], next: null }, "key-6": [state(10, false)] },
      segments: [],
    });
    await s.sync();
    expect(s.rows("feature_flag")[0]?.meta["env_states"]).toEqual({
      Production: true,
      Staging: false,
    });
  });

  test("env_states is omitted when the environment list is capped, failed, skips one, or a state is missing", async () => {
    const eleven = Array.from({ length: 11 }, (_, i) => env(20 + i, `E${String(i)}`));
    const cases: World[] = [
      { envs: eleven, states: {}, segments: [] },
      { envs: "fail", states: {}, segments: [] },
      { envs: [...twoEnvs, { id: 9, name: "", api_key: "key-9" }], states: onBoth, segments: [] },
      {
        envs: twoEnvs,
        states: { "key-5": { results: [state(10, true)], next: null }, "key-6": {} },
        segments: [],
      },
      {
        envs: twoEnvs,
        states: {
          "key-5": { results: [state(10, true)], next: null },
          "key-6": { results: [], next: null },
        },
        segments: [],
      },
    ];
    for (const w of cases) {
      const s = setup();
      s.serve(w);
      await s.sync();
      expect(s.rows("feature_flag")[0]?.meta["env_states"]).toBeUndefined();
    }
  });

  test("two environments with the same name never collapse into one state", async () => {
    const s = setup();
    s.serve({
      envs: [env(5, "Production"), env(7, "Production")],
      states: {
        "key-5": { results: [state(10, false)], next: null },
        "key-7": { results: [state(10, true)], next: null },
      },
      segments: [],
    });
    await s.sync();
    expect(s.rows("feature_flag")[0]?.meta["env_states"]).toBeUndefined();
  });

  test("an environment list that never ends stops at ten pages and is incomplete", async () => {
    const s = setup();
    s.serve({
      envs: { results: [env(5, "Production")], next: "more" },
      states: onBoth,
      segments: [],
    });
    await s.sync();
    expect(s.urls.filter((u) => u.includes("/api/v1/environments/?")).length).toBeLessThanOrEqual(
      10,
    );
    expect(s.rows("feature_flag")[0]?.meta["env_states"]).toBeUndefined();
  });
});

test("without catalog: true the sync reads no segment", async () => {
  const s = setup();
  s.serve({ envs: twoEnvs, states: onBoth, segments: [] });
  const origFetch = globalThis.fetch;
  try {
    await createFlagsmithSyncable({ ensureFlagsmithMcpRunning: async () => {} }).sync(
      syncTestContext(
        createMemoryIndexDb(),
        createStubVault({ "flagsmith.token": "tok" }),
        "flagsmith",
      ),
      null,
    );
    expect(s.urls.some((u) => u.includes("/segments/"))).toBe(false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("every Flagsmith request carries a timeout signal", async () => {
  const signals: (AbortSignal | null | undefined)[] = [];
  const s = setup();
  s.serve({ envs: twoEnvs, states: onBoth, segments: [] });
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    signals.push(init?.signal);
    return inner(input, init);
  }) as typeof fetch;
  try {
    await s.sync();
    expect(signals.length).toBeGreaterThan(5);
    expect(signals.every((x) => x instanceof AbortSignal)).toBe(true);
  } finally {
    globalThis.fetch = inner;
  }
});
