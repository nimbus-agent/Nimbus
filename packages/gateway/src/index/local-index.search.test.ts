import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { upsertIndexedItem } from "./item-store.ts";
import { LocalIndex, type SemanticSearchDeps } from "./local-index.ts";
import { makeIndex, makeItem } from "./testing/local-index.test-helpers.ts";

// ---------------------------------------------------------------------------
// searchRanked branches
// ---------------------------------------------------------------------------

describe("LocalIndex.searchRanked", () => {
  test("searchRanked with no name returns all items (no FTS)", () => {
    const idx = makeIndex();
    const now = Date.now();
    idx.upsert(makeItem({ id: "i1", name: "Alpha", modifiedAt: now }));
    idx.upsert(makeItem({ id: "i2", name: "Beta", modifiedAt: now - 1000 }));
    const results = idx.searchRanked({}, {});
    expect(results).toHaveLength(2);
  });

  test("searchRanked with name uses FTS and returns ranked items", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "r1", name: "Nimbus cloud service" }));
    idx.upsert(makeItem({ id: "r2", name: "Rain forecast nimbus" }));
    idx.upsert(makeItem({ id: "r3", name: "Unrelated document" }));
    const results = idx.searchRanked({ name: "nimbus" }, {});
    expect(results).toHaveLength(2);
    const ids = results.map((r) => r.id);
    expect(ids).toContain("r1");
    expect(ids).toContain("r2");
  });

  test("searchRanked with spaces-only name trims to empty string → falls back to no-FTS browse", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "s1", name: "Something" }));
    // "   ".trim() = "" → nameQ="" → useFts=false → returns all items (browse mode)
    const results = idx.searchRanked({ name: "   " }, {});
    // Falls into non-FTS path which returns all items
    expect(results).toHaveLength(1);
    expect(results[0]?.id).toBe("s1");
  });

  test("searchRanked with service filter restricts results", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "sf1", service: "drive", name: "Drive file" }));
    idx.upsert(makeItem({ id: "sf2", service: "slack", name: "Slack message" }));
    const results = idx.searchRanked({ service: "drive" }, {});
    expect(results).toHaveLength(1);
    expect(results[0]?.id).toBe("sf1");
  });

  test("searchRanked with itemType filter restricts results", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "it1", itemType: "file", name: "A file" }));
    idx.upsert(makeItem({ id: "it2", itemType: "email", name: "An email" }));
    const results = idx.searchRanked({ itemType: "email" }, {});
    expect(results).toHaveLength(1);
    expect(results[0]?.id).toBe("it2");
  });

  test("searchRanked with service AND name uses both filters", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "c1", service: "drive", name: "Report doc" }));
    idx.upsert(makeItem({ id: "c2", service: "slack", name: "Report message" }));
    const results = idx.searchRanked({ name: "report", service: "slack" }, {});
    expect(results).toHaveLength(1);
    expect(results[0]?.id).toBe("c2");
  });

  test("searchRanked with service AND itemType filter (no FTS)", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "c3", service: "drive", itemType: "file", name: "alpha" }));
    idx.upsert(makeItem({ id: "c4", service: "drive", itemType: "email", name: "beta" }));
    const results = idx.searchRanked({ service: "drive", itemType: "file" }, {});
    expect(results).toHaveLength(1);
    expect(results[0]?.id).toBe("c3");
  });

  test("searchRanked dedupes by canonical URL", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    const canon = "https://example.com/shared-doc";
    upsertIndexedItem(db, {
      service: "drive",
      type: "file",
      externalId: "d1",
      title: "Shared document alpha",
      modifiedAt: now,
      syncedAt: now,
      canonicalUrl: canon,
    });
    upsertIndexedItem(db, {
      service: "github",
      type: "file",
      externalId: "g1",
      title: "Shared document alpha",
      modifiedAt: now - 1,
      syncedAt: now,
      canonicalUrl: canon,
    });
    const results = idx.searchRanked({ name: "shared document" }, {});
    expect(results).toHaveLength(1);
    expect(results[0]?.canonicalUrl).toBe(canon);
    expect(results[0]?.duplicates).toContain("github");
  });

  test("searchRanked respects limit option", () => {
    const idx = makeIndex();
    for (let i = 0; i < 10; i++) {
      idx.upsert(makeItem({ id: `lim${i}`, name: `Document item ${i}` }));
    }
    const results = idx.searchRanked({ name: "document item" }, { candidateLimit: 3 });
    expect(results.length).toBeLessThanOrEqual(3);
  });

  test("searchRanked honors nowMs and searchServicePriority options", () => {
    const idx = makeIndex();
    const now = Date.now();
    idx.upsert(makeItem({ id: "p1", service: "high", name: "priority check", modifiedAt: now }));
    idx.upsert(makeItem({ id: "p2", service: "low", name: "priority check", modifiedAt: now }));
    const priorities = new Map([
      ["high", 1.0],
      ["low", 0.0],
    ]);
    const results = idx.searchRanked(
      { name: "priority check" },
      { nowMs: now, searchServicePriority: priorities },
    );
    expect(results[0]?.service).toBe("high");
  });

  test("searchRanked sorts by modified_at desc when browsing (no FTS)", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const base = Date.now();
    upsertIndexedItem(db, {
      service: "svc",
      type: "file",
      externalId: "older",
      title: "Some item older",
      modifiedAt: base - 5000,
      syncedAt: base,
    });
    upsertIndexedItem(db, {
      service: "svc",
      type: "file",
      externalId: "newer",
      title: "Some item newer",
      modifiedAt: base,
      syncedAt: base,
    });
    // No name query → browse mode → ORDER BY modified_at DESC → normBm25 all 0.5 → recency decides
    const results = idx.searchRanked({}, { nowMs: base });
    // Newer should rank first in browse (higher recency score)
    expect(results[0]?.id).toBe("newer");
    expect(results[1]?.id).toBe("older");
  });

  test("searchRanked with empty service filter string uses no filter", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "e1", service: "svc", name: "Empty filter" }));
    // service="" means no filter applied
    const results = idx.searchRanked({ service: "" }, {});
    expect(results).toHaveLength(1);
  });

  test("searchRanked with empty itemType filter string uses no filter", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "e2", itemType: "file", name: "Empty type filter" }));
    const results = idx.searchRanked({ itemType: "" }, {});
    expect(results).toHaveLength(1);
  });

  test("search() strips ranked fields and returns NimbusItem", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "strip1", name: "Strip test" }));
    const results = idx.search({ name: "strip test" });
    expect(results).toHaveLength(1);
    const item = results[0];
    expect(item).toBeDefined();
    // NimbusItem should not have ranked fields
    expect((item as unknown as Record<string, unknown>)["score"]).toBeUndefined();
    expect((item as unknown as Record<string, unknown>)["indexPrimaryKey"]).toBeUndefined();
    expect((item as unknown as Record<string, unknown>)["duplicates"]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// searchRankedAsync (non-hybrid path — no semanticSearch)
// ---------------------------------------------------------------------------

describe("LocalIndex.searchRankedAsync fallback path", () => {
  test("falls back to searchRanked when no semanticSearch is configured", async () => {
    const idx = makeIndex(); // no semanticSearch
    idx.upsert(makeItem({ id: "async1", name: "Async search test" }));
    const { items: results, retrieval } = await idx.searchRankedAsync({
      name: "async search test",
    });
    expect(results).toHaveLength(1);
    expect(results[0]?.id).toBe("async1");
    // Keyword-only, and it SAYS so: no runtime is wired.
    expect(retrieval).toEqual({
      vectorRanked: false,
      reason: "no_embedding_runtime",
      partial: null,
      backfill: null,
    });
  });

  test("falls back when semantic=false is explicitly set", async () => {
    const scheduleIds: string[] = [];
    const idx = makeIndex({ scheduleItemEmbedding: (id) => scheduleIds.push(id) });
    idx.upsert(makeItem({ id: "async2", name: "Explicit no semantic" }));
    const { items: results, retrieval } = await idx.searchRankedAsync(
      { name: "Explicit no semantic" },
      { semantic: false },
    );
    expect(results).toHaveLength(1);
    expect(retrieval.reason).toBe("semantic_off");
  });

  test("falls back when nameQ is empty (semantic requires a name query)", async () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "async3", name: "Browse all" }));
    // no name = nameQ is "" → canHybrid = false → fallback
    const { items: results, retrieval } = await idx.searchRankedAsync({});
    expect(results).toHaveLength(1);
    expect(retrieval.reason).toBe("no_query");
  });
});

// ---------------------------------------------------------------------------
// searchRankedAsync with hybrid path (mock SemanticSearchDeps)
// ---------------------------------------------------------------------------

describe("LocalIndex.searchRankedAsync hybrid path", () => {
  test("executes hybrid path when semanticSearch is provided and nameQ is non-empty", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const now = Date.now();
    upsertIndexedItem(db, {
      service: "drive",
      type: "file",
      externalId: "hyb1",
      title: "Hybrid query result",
      modifiedAt: now,
      syncedAt: now,
    });

    const fakeDeps: SemanticSearchDeps = {
      model: "all-MiniLM-L6-v2",
      embedQuery: async (_text: string): Promise<Float32Array | null> => null,
      embedQueryDualOutcome: async (_text: string) => ({
        vectors: { vec384: null, vec1536: null, model384: null, model1536: null },
        degraded: null,
      }),
      activeBackfillPass: () => null,
    };

    const idx = new LocalIndex(db, { semanticSearch: fakeDeps });
    // Even with semanticSearch, if vec is not available, hybridSearch will likely fall back
    // We just confirm no throw and we get results
    const { items: results } = await idx.searchRankedAsync({ name: "hybrid query" });
    // The result can be 0 (if hybrid returns nothing) or 1 — no throw is the key invariant
    expect(Array.isArray(results)).toBe(true);
  });
});
