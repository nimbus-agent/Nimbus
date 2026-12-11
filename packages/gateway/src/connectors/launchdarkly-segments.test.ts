import { describe, expect, test } from "bun:test";

import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { runLaunchdarklySegmentPass } from "./launchdarkly-segments.ts";

const BASE = "https://app.launchdarkly.com";

type Route = (url: URL) => Response | Promise<Response>;

function harness() {
  const db = createMemoryIndexDb();
  const base = syncTestContext(db, EMPTY_NIMBUS_VAULT, "launchdarkly");
  // No throttling: these tests count requests, not wait for the shared limiter's refill.
  const ctx = {
    ...base,
    rateLimiter: { ...base.rateLimiter, acquire: async () => {} },
  } as unknown as typeof base;
  const seen: { url: string; version: string | null }[] = [];
  const fetchWith =
    (route: Route) =>
    async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      seen.push({ url: url.toString(), version: new Headers(init?.headers).get("LD-API-Version") });
      return route(url);
    };
  const rows = (type: string) =>
    (
      db
        .query(
          "SELECT external_id, metadata FROM item WHERE service = 'launchdarkly' AND type = ? ORDER BY 1",
        )
        .all(type) as { external_id: string; metadata: string }[]
    ).map((r) => ({ id: r.external_id, meta: JSON.parse(r.metadata) as Record<string, unknown> }));
  return { db, ctx, seen, fetchWith, rows };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function segment(key: string, extra: Record<string, unknown> = {}) {
  return {
    key,
    name: `Segment ${key}`,
    tags: ["beta"],
    creationDate: 1_700_000_000_000,
    lastModifiedDate: 1_700_000_500_000,
    included: ["user-a", "user-b"],
    excluded: ["user-c"],
    rules: [{}, {}],
    unbounded: false,
    ...extra,
  };
}

function experiment(key: string) {
  return {
    key,
    name: `Exp ${key}`,
    _creationDate: 1_700_000_000_000,
    currentIteration: {
      status: "running",
      hypothesis: "faster checkout",
      startedAt: 1_700_000_100_000,
      flags: { "new-checkout": {} },
    },
  };
}

/** Segments and experiments per environment, from a table; anything else 404s. */
function catalogRoute(
  segs: Record<string, unknown[]>,
  exps: Record<string, unknown[]>,
  override?: (url: URL) => Response | undefined,
): Route {
  return (url) => {
    const o = override?.(url);
    if (o !== undefined) return o;
    if (url.pathname === "/api/v2/projects/web/environments") {
      const keys = [...new Set([...Object.keys(segs), ...Object.keys(exps)])];
      return json({ items: keys.map((key) => ({ key })), totalCount: keys.length });
    }
    const seg = /^\/api\/v2\/segments\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (seg !== null) return json({ items: segs[seg[2] as string] ?? [], totalCount: 0 });
    const exp = /^\/api\/v2\/projects\/([^/]+)\/environments\/([^/]+)\/experiments$/.exec(
      url.pathname,
    );
    if (exp !== null) return json({ items: exps[exp[2] as string] ?? [], total_count: 0 });
    return json({}, 404);
  };
}

/** The environments now come from the route's tables; the argument documents the case. */
const project = (_environments: string[], flagsComplete = true) => [{ key: "web", flagsComplete }];

describe("runLaunchdarklySegmentPass", () => {
  test("indexes segments and experiments of every environment, with the mapped fields", async () => {
    const h = harness();
    await runLaunchdarklySegmentPass(h.ctx, {
      base: BASE,
      token: "tok",
      projects: project(["production", "staging"]),
      fetchFn: h.fetchWith(
        catalogRoute(
          {
            production: [segment("vip")],
            staging: [
              segment("big", {
                unbounded: true,
                _unboundedMetadata: { includedCount: 5000, excludedCount: 3 },
              }),
            ],
          },
          { production: [experiment("checkout")] },
        ),
      ),
    });
    expect(h.rows("segment").map((r) => r.id)).toEqual(["web:production:vip", "web:staging:big"]);
    expect(h.rows("segment")[0]?.meta).toMatchObject({
      key: "vip",
      project_key: "web",
      environment_key: "production",
      tags: ["beta"],
      unbounded: false,
      included_count: 2,
      excluded_count: 1,
      rule_count: 2,
    });
    expect(h.rows("segment")[1]?.meta).toMatchObject({ included_count: 5000, excluded_count: 3 });
    expect(h.rows("experiment")[0]).toMatchObject({
      id: "web:production:checkout",
      meta: { status: "running", flags: ["new-checkout"], hypothesis: "faster checkout" },
    });
    expect(JSON.stringify(h.rows("segment"))).not.toContain("user-a");
    expect(h.seen.every((s) => s.version === "20240415")).toBe(true);
  });

  test("a 403 on experiments keeps segments and prunes no experiment", async () => {
    const h = harness();
    const both = catalogRoute(
      { production: [segment("vip")] },
      { production: [experiment("old")] },
    );
    await runLaunchdarklySegmentPass(h.ctx, {
      base: BASE,
      token: "t",
      projects: project(["production"]),
      fetchFn: h.fetchWith(both),
    });
    const denied = catalogRoute({ production: [segment("vip")] }, {}, (url) =>
      url.pathname.endsWith("/experiments") ? json({ message: "no" }, 403) : undefined,
    );
    await runLaunchdarklySegmentPass(h.ctx, {
      base: BASE,
      token: "t",
      projects: project(["production"]),
      fetchFn: h.fetchWith(denied),
    });
    expect(h.rows("experiment").map((r) => r.id)).toEqual(["web:production:old"]);
    expect(h.rows("segment").map((r) => r.id)).toEqual(["web:production:vip"]);
  });

  test("a thrown fetch never escapes the pass", async () => {
    const h = harness();
    await expect(
      runLaunchdarklySegmentPass(h.ctx, {
        base: BASE,
        token: "t",
        projects: project(["production"]),
        fetchFn: async () => {
          throw new Error("network down");
        },
      }),
    ).resolves.toMatchObject({ upserted: 0, deleted: 0 });
  });

  test("a second complete run prunes a vanished segment", async () => {
    const h = harness();
    const r1 = catalogRoute({ production: [segment("a"), segment("b")] }, {});
    await runLaunchdarklySegmentPass(h.ctx, {
      base: BASE,
      token: "t",
      projects: project(["production"]),
      fetchFn: h.fetchWith(r1),
    });
    const r2 = catalogRoute({ production: [segment("a")] }, {});
    const out = await runLaunchdarklySegmentPass(h.ctx, {
      base: BASE,
      token: "t",
      projects: project(["production"]),
      fetchFn: h.fetchWith(r2),
    });
    expect(h.rows("segment").map((r) => r.id)).toEqual(["web:production:a"]);
    expect(out.deleted).toBe(1);
  });

  test("an incomplete flag read, no environments, or more than 10 environments prune nothing", async () => {
    const eleven = Array.from({ length: 11 }, (_, i) => `env${String(i).padStart(2, "0")}`);
    // Each case serves its own environment list: one environment with an incomplete flag read,
    // none at all, and eleven (over the cap). Every list but the empty one is read.
    const cases: { flagsComplete: boolean; envs: string[] }[] = [
      { flagsComplete: false, envs: ["production"] },
      { flagsComplete: true, envs: [] },
      { flagsComplete: true, envs: eleven },
    ];
    for (const c of cases) {
      const h = harness();
      const seed = catalogRoute({ production: [segment("a")], env00: [segment("a")] }, {});
      await runLaunchdarklySegmentPass(h.ctx, {
        base: BASE,
        token: "t",
        projects: project(["production", "env00"]),
        fetchFn: h.fetchWith(seed),
      });
      const before = h.seen.length;
      const second = catalogRoute(Object.fromEntries(c.envs.map((e) => [e, []])), {});
      const out = await runLaunchdarklySegmentPass(h.ctx, {
        base: BASE,
        token: "t",
        projects: project(c.envs, c.flagsComplete),
        fetchFn: h.fetchWith(second),
      });
      const segmentReads = h.seen.slice(before).filter((r) => r.url.includes("/segments/"));
      expect(segmentReads.length > 0).toBe(c.envs.length > 0);
      expect(out.deleted).toBe(0);
      expect(h.rows("segment")).toHaveLength(2);
    }
  });

  test("a page without an items array is a failure, not an empty list", async () => {
    const h = harness();
    await runLaunchdarklySegmentPass(h.ctx, {
      base: BASE,
      token: "t",
      projects: project(["production"]),
      fetchFn: h.fetchWith(catalogRoute({ production: [segment("a")] }, {})),
    });
    const out = await runLaunchdarklySegmentPass(h.ctx, {
      base: BASE,
      token: "t",
      projects: project(["production"]),
      fetchFn: h.fetchWith(() => json({})),
    });
    expect(out.deleted).toBe(0);
    expect(h.rows("segment").map((r) => r.id)).toEqual(["web:production:a"]);
  });
});
