import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { upsertIndexedItem } from "./item-store.ts";
import { LocalIndex } from "./local-index.ts";
import { searchFiltersAndParams } from "./search-filters.ts";

function freshIndex(): { db: Database; index: LocalIndex } {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return { db, index: new LocalIndex(db) };
}

function put(db: Database, ext: string, title: string, modifiedAt: number, type = "file"): void {
  upsertIndexedItem(db, {
    service: "github",
    type,
    externalId: ext,
    title,
    modifiedAt,
    syncedAt: modifiedAt,
  });
}

const sortedTimes = (items: ReadonlyArray<{ modifiedAt?: number }>): number[] =>
  items.map((r) => r.modifiedAt ?? 0).toSorted((a, b) => a - b);

const ids = (items: ReadonlyArray<{ id: string }>): string[] => items.map((i) => i.id);

describe("a modified_at window on the keyword-only paths", () => {
  test("with no window the FTS and browse results are unchanged", async () => {
    const { db, index } = freshIndex();
    for (let i = 0; i < 6; i++) put(db, `a${i}`, `ledger note ${i}`, 1000 + i * 10);
    for (const name of ["ledger", undefined]) {
      const base = name === undefined ? { limit: 50 } : { name, limit: 50 };
      const plain = index.searchRanked(base);
      expect(plain).toHaveLength(6);
      // A window that holds every row must rank exactly as no window does.
      const wide = index.searchRanked({ ...base, sinceMs: 0, untilMs: 2 ** 40 });
      expect(ids(wide)).toEqual(ids(plain));
      const asyncRes = await index.searchRankedAsync(base);
      expect(ids(asyncRes.items)).toEqual(ids(plain));
    }
    db.close();
  });

  test("the FTS path applies the window before its 500-row cap", () => {
    const { db, index } = freshIndex();
    db.transaction(() => {
      for (let i = 0; i < 600; i++) put(db, `old${i}`, "zebra zebra zebra", 100 + i);
      for (let i = 0; i < 5; i++)
        put(db, `new${i}`, "zebra quarterly planning review notes", 10_000 + i);
    })();
    const all = index.searchRanked({ name: "zebra", limit: 50 });
    expect(all.some((r) => r.id.includes("new"))).toBe(false);
    const windowed = index.searchRanked({ name: "zebra", limit: 50, sinceMs: 10_000 });
    expect(windowed).toHaveLength(5);
    expect(windowed.every((r) => r.id.includes("new"))).toBe(true);
    db.close();
  });

  test("the browse path returns only in-window items, newest first", () => {
    const { db, index } = freshIndex();
    for (const t of [100, 200, 300, 400, 500]) put(db, `b${t}`, `item ${t}`, t);
    const res = index.searchRanked({ limit: 50, sinceMs: 200, untilMs: 400 });
    expect(res.map((r) => r.modifiedAt)).toEqual([400, 300, 200]);
    db.close();
  });

  test("both bounds are inclusive", () => {
    const { db, index } = freshIndex();
    for (const t of [199, 200, 300, 400, 401]) put(db, `c${t}`, "edge item", t);
    for (const name of [undefined, "edge"]) {
      const q = name === undefined ? {} : { name };
      const res = index.searchRanked({ ...q, limit: 50, sinceMs: 200, untilMs: 400 });
      expect(sortedTimes(res)).toEqual([200, 300, 400]);
    }
    db.close();
  });

  test("sinceMs alone and untilMs alone each bound one side", () => {
    const { db, index } = freshIndex();
    for (const t of [100, 200, 300]) put(db, `d${t}`, "side item", t);
    const since = index.searchRanked({ limit: 50, sinceMs: 200 });
    expect(sortedTimes(since)).toEqual([200, 300]);
    const until = index.searchRanked({ limit: 50, untilMs: 200 });
    expect(sortedTimes(until)).toEqual([100, 200]);
    db.close();
  });

  test("the windowed browse statement uses idx_item_modified_at and no TEMP B-TREE", () => {
    const { db } = freshIndex();
    for (let i = 0; i < 50; i++) put(db, `e${i}`, `item ${i}`, 1000 + i);
    db.run("ANALYZE");
    const { filters, params } = searchFiltersAndParams({ sinceMs: 1010, untilMs: 1040 });
    const sql = `SELECT i.* FROM item i WHERE ${filters.join(" AND ")} ORDER BY i.modified_at DESC LIMIT ?`;
    const plan = db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params, 500) as Array<{
      detail: string;
    }>;
    const text = plan.map((p) => p.detail).join("\n");
    expect(text).toContain("idx_item_modified_at");
    expect(text).not.toContain("TEMP B-TREE");
    db.close();
  });
});

describe("searchFiltersAndParams", () => {
  test("puts the window after the type filter and before the at clause, with its params in order", () => {
    const at = { sql: "i.id IN (SELECT 1 WHERE ? = ?)", params: [7, 8] } as never;
    const r = searchFiltersAndParams(
      { service: "github", itemType: "pr", sinceMs: 10, untilMs: 20 },
      at,
    );
    expect(r.filters).toEqual([
      "i.service = ?",
      "i.type = ?",
      "i.modified_at >= ?",
      "i.modified_at <= ?",
      "i.id IN (SELECT 1 WHERE ? = ?)",
    ]);
    expect(r.params).toEqual(["github", "pr", 10, 20, 7, 8]);
    expect(r.whereExtra).toBe(`AND ${r.filters.join(" AND ")}`);
  });

  test("no window leaves filters and params as they were", () => {
    const r = searchFiltersAndParams({ service: "github" });
    expect(r.filters).toEqual(["i.service = ?"]);
    expect(r.params).toEqual(["github"]);
    expect(searchFiltersAndParams({}).whereExtra).toBe("");
  });

  test("a bound of 0 is still applied", () => {
    const r = searchFiltersAndParams({ sinceMs: 0, untilMs: 0 });
    expect(r.params).toEqual([0, 0]);
  });
});
