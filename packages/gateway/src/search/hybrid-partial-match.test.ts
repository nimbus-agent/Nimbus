import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { upsertIndexedItem } from "../index/item-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { hybridSearch } from "./hybrid.ts";
import type { HybridSearchOptions } from "./hybrid-types.ts";

let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
});
afterEach(() => db.close());

function add(id: string, title: string, service = "github"): void {
  upsertIndexedItem(db, {
    service,
    type: "pr",
    externalId: id,
    title,
    modifiedAt: 1000,
    syncedAt: 1000,
    metadata: {},
  });
}

function search(query: string, over: Partial<HybridSearchOptions> = {}): string[] {
  const hits = hybridSearch(db, { query, limit: 10, embeddingModel: "none", ...over });
  return hits.map((h) => h.item.external_id);
}

describe("hybrid search: items that hold only some of the words", () => {
  test("a sentence finds the item that shares some of its words", () => {
    add("fx", "Cache currency rates for five minutes");
    add("other", "Rename a button");
    expect(search("how long do we cache currency rates?")).toEqual(["fx"]);
  });

  test("an item with every word comes before one that repeats some of them", () => {
    add("partial", "cache cache cache");
    add("full", "A long title about many other things that says cache once and rates once");
    expect(search("cache rates")).toEqual(["full", "partial"]);
  });

  test("a partial match counts for a sixth of a full one", () => {
    add("full", "cache rates");
    add("partial", "cache only");
    const [full, partial] = hybridSearch(db, {
      query: "cache rates",
      limit: 10,
      embeddingModel: "none",
    });
    expect(full?.rrfScore).toBeCloseTo(0.6 / 61, 10);
    expect(partial?.rrfScore).toBeCloseTo(0.1 / 62, 10);
    expect(partial?.bm25Rank).toBe(2);
  });

  test("full matches that fill the page are not mixed with partial ones", () => {
    add("a", "cache rates one");
    add("b", "cache rates two");
    add("c", "cache only");
    const hits = hybridSearch(db, { query: "cache rates", limit: 2, embeddingModel: "none" });
    expect(hits.map((h) => h.item.external_id).sort()).toEqual(["a", "b"]);
  });

  test("the filters hold for partial matches, and a keyword-only call has none", () => {
    add("gh", "cache only");
    add("gl", "cache only", "gitlab");
    expect(search("cache rates", { service: "gitlab" })).toEqual(["gl"]);
    expect(search("cache rates", { since: 2000 })).toEqual([]);
    expect(search("cache rates", { semantic: false })).toEqual([]);
  });

  test("quotes and search operators in the words are plain text", () => {
    add("q", 'say "hi" now');
    expect(search('"hi" OR NOT ( missing')).toEqual(["q"]);
  });

  test("keyword-only search still needs every word", () => {
    add("fx", "Cache currency rates");
    const index = new LocalIndex(db);
    expect(index.searchRanked({ name: "cache missing" })).toEqual([]);
    expect(index.searchRanked({ name: "cache rates" })).toHaveLength(1);
  });
});
