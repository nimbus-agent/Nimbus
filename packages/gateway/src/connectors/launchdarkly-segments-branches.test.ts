// LaunchDarkly segment pass: sparse segment and experiment rows, environment entries without a key,
// and the page cap — the defensive edges the main suite does not reach.
import { describe, expect, test } from "bun:test";

import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import {
  LD_CATALOG_MAX_PAGES,
  LD_CATALOG_PAGE_SIZE,
  runLaunchdarklySegmentPass,
} from "./launchdarkly-segments.ts";

const BASE = "https://app.launchdarkly.com";
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

type Item = { id: string; title: string; modifiedAt: number; meta: Record<string, unknown> };

function harness() {
  const db = createMemoryIndexDb();
  const base = syncTestContext(db, EMPTY_NIMBUS_VAULT, "launchdarkly");
  const ctx = {
    ...base,
    rateLimiter: { ...base.rateLimiter, acquire: async () => {} },
  } as unknown as typeof base;
  const seen: URL[] = [];
  const run = (route: (url: URL) => Response, flagsComplete = true) =>
    runLaunchdarklySegmentPass(ctx, {
      base: BASE,
      token: "tok",
      projects: [{ key: "web", flagsComplete }],
      fetchFn: async (input: string | URL) => {
        const url = new URL(String(input));
        seen.push(url);
        return route(url);
      },
    });
  const rows = (type: string): Item[] =>
    (
      db
        .query(
          "SELECT external_id, title, modified_at, metadata FROM item WHERE service = 'launchdarkly' AND type = ? ORDER BY 1",
        )
        .all(type) as {
        external_id: string;
        title: string;
        modified_at: number;
        metadata: string;
      }[]
    ).map((r) => ({
      id: r.external_id,
      title: r.title,
      modifiedAt: r.modified_at,
      meta: JSON.parse(r.metadata) as Record<string, unknown>,
    }));
  return { run, rows, seen, db };
}

/** One `production` environment serving the given segment and experiment items. */
const oneEnv =
  (segs: unknown[], exps: unknown[]) =>
  (url: URL): Response => {
    if (url.pathname === "/api/v2/projects/web/environments") {
      return json({ items: [{ key: "production" }] });
    }
    if (url.pathname === "/api/v2/segments/web/production") return json({ items: segs });
    if (url.pathname.endsWith("/experiments")) return json({ items: exps });
    return new Response("{}", { status: 404 });
  };

describe("launchdarkly segment pass — sparse rows", () => {
  test("a segment with only a key falls back to the key, creation date or now, and zero counts", async () => {
    const h = harness();
    const before = Date.now();
    await h.run(oneEnv([{ key: "bare" }, { key: "created", creationDate: 9, tags: "x" }], []));
    const [bare, created] = h.rows("segment");
    expect(bare).toMatchObject({
      id: "web:production:bare",
      title: "bare",
      meta: {
        name: "bare",
        tags: [],
        unbounded: false,
        included_count: 0,
        excluded_count: 0,
        rule_count: 0,
        created_at: null,
        updated_at: null,
      },
    });
    expect(bare?.modifiedAt).toBeGreaterThanOrEqual(before);
    expect(created).toMatchObject({ modifiedAt: 9, meta: { tags: [], created_at: 9 } });
  });

  test("an unbounded segment without counts in its metadata counts zero", async () => {
    const h = harness();
    await h.run(
      oneEnv(
        [
          { key: "big", unbounded: true, included: ["ignored"] },
          { key: "big2", unbounded: true, _unboundedMetadata: { includedCount: "7" } },
        ],
        [],
      ),
    );
    expect(
      h.rows("segment").map((r) => [r.meta["included_count"], r.meta["excluded_count"]]),
    ).toEqual([
      [0, 0],
      [0, 0],
    ]);
  });

  test("an experiment with only a key is not started, with no flags, hypothesis or times", async () => {
    const h = harness();
    const before = Date.now();
    await h.run(
      oneEnv(
        [],
        [
          { key: "bare" },
          {
            key: "odd",
            _creationDate: 3,
            archivedDate: 4,
            currentIteration: { status: 1, hypothesis: 2, flags: "x", endedAt: 8 },
          },
        ],
      ),
    );
    const [bare, odd] = h.rows("experiment");
    expect(bare).toMatchObject({
      id: "web:production:bare",
      title: "bare",
      meta: {
        name: "bare",
        status: "not_started",
        flags: [],
        hypothesis: null,
        started_at: null,
        ended_at: null,
        created_at: null,
        archived: false,
      },
    });
    expect(bare?.modifiedAt).toBeGreaterThanOrEqual(before);
    expect(odd).toMatchObject({
      modifiedAt: 3,
      meta: { status: "not_started", flags: [], hypothesis: null, ended_at: 8, archived: true },
    });
  });

  test("non-object rows and rows without a key are skipped; the rest still prune", async () => {
    const h = harness();
    await h.run(oneEnv([{ key: "old" }], [{ key: "old-exp" }]));
    const r = await h.run(
      oneEnv(["text", null, { name: "no key" }, { key: "" }, { key: "vip" }], [7, { key: "exp" }]),
    );
    expect(h.rows("segment").map((x) => x.id)).toEqual(["web:production:vip"]);
    expect(h.rows("experiment").map((x) => x.id)).toEqual(["web:production:exp"]);
    expect(r.upserted).toBe(2);
    expect(r.deleted).toBe(2);
  });
});

describe("launchdarkly segment pass — environments and pages", () => {
  test("an environment entry without a key makes the list incomplete: rows index, nothing prunes", async () => {
    const h = harness();
    await h.run(oneEnv([{ key: "old" }], []));
    const r = await h.run((url) =>
      url.pathname === "/api/v2/projects/web/environments"
        ? json({ items: [{ key: "production" }, { name: "keyless" }, { key: "" }] })
        : oneEnv([{ key: "new" }], [])(url),
    );
    expect(h.rows("segment").map((x) => x.id)).toEqual([
      "web:production:new",
      "web:production:old",
    ]);
    expect(r.deleted).toBe(0);
  });

  test("a list of full pages stops at the page cap and prunes nothing", async () => {
    const h = harness();
    await h.run(oneEnv([{ key: "old" }], []));
    const full = (offset: number) =>
      Array.from({ length: LD_CATALOG_PAGE_SIZE }, (_, i) => ({ key: `s${String(offset + i)}` }));
    const r = await h.run((url) =>
      url.pathname === "/api/v2/segments/web/production"
        ? json({ items: full(Number(url.searchParams.get("offset"))) })
        : oneEnv([], [])(url),
    );
    const segmentReads = h.seen.filter((u) => u.pathname === "/api/v2/segments/web/production");
    // One read from the first run, then the capped run's pages.
    expect(segmentReads).toHaveLength(1 + LD_CATALOG_MAX_PAGES);
    expect(h.rows("segment").map((x) => x.id)).toContain("web:production:old");
    expect(r.deleted).toBe(0);
    expect(r.upserted).toBe(LD_CATALOG_PAGE_SIZE * LD_CATALOG_MAX_PAGES);
  });
});
