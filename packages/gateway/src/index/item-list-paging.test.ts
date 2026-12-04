import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { compareDesc } from "../testing/compare-desc.ts";
import { buildItemListSql, type ItemListQueryParams } from "./item-list-query.ts";
import { LocalIndex } from "./local-index.ts";

type Row = { id: string; service: string; type: string; m: number };
type Filter = Omit<ItemListQueryParams, "limit" | "after">;

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

function makeRows(): Row[] {
  const rows: Row[] = [];
  for (let i = 0; i < 360; i += 1) {
    const service = `s${i % 3}`;
    rows.push({
      id: `${service}:e${String(i).padStart(4, "0")}`,
      service,
      type: `t${Math.floor(i / 3) % 3}`,
      m: 1000 + Math.floor(i / 12),
    });
  }
  return rows;
}

/** Deterministic shuffle (stride 7 is coprime with 360) so rowid order is not id order. */
function shuffled(rows: readonly Row[]): Row[] {
  return rows.map((_, i) => rows[(i * 7) % rows.length] as Row);
}

function fixture(): { db: Database; index: LocalIndex; rows: Row[] } {
  const db = createMemoryIndexDb();
  dbs.push(db);
  const rows = makeRows();
  const ins = db.prepare(
    "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  for (const r of shuffled(rows)) {
    ins.run(r.id, r.service, r.type, r.id, r.id, r.m, 1);
  }
  return { db, index: new LocalIndex(db), rows };
}

function expected(rows: readonly Row[], f: Filter): string[] {
  return rows
    .filter(
      (r) =>
        (f.services === undefined || f.services.includes(r.service)) &&
        (f.types === undefined || f.types.includes(r.type)) &&
        (f.sinceMs === undefined || r.m >= f.sinceMs) &&
        (f.untilMs === undefined || r.m <= f.untilMs),
    )
    .toSorted((a, b) => b.m - a.m || compareDesc(a.id, b.id))
    .map((r) => r.id);
}

function walk(index: LocalIndex, filter: Filter, limit: number): string[] {
  const out: string[] = [];
  let after: ItemListQueryParams["after"];
  for (;;) {
    const page = index.listItems({ ...filter, limit, ...(after === undefined ? {} : { after }) });
    out.push(...page.map((p) => p.indexPrimaryKey));
    const last = page.at(-1);
    if (page.length < limit || last === undefined) return out;
    after = { modifiedAt: Number(last.modifiedAt), id: last.indexPrimaryKey };
  }
}

function ids(index: LocalIndex, p: ItemListQueryParams): string[] {
  return index.listItems(p).map((r) => r.indexPrimaryKey);
}

describe("item list total order and keyset paging", () => {
  test("the order is modified_at DESC, id DESC, with and without filters, across services", () => {
    const { index, rows } = fixture();
    expect(ids(index, { limit: 1000 })).toEqual(expected(rows, {}));
    expect(ids(index, { services: ["s1"], types: ["t2"], limit: 1000 })).toEqual(
      expected(rows, { services: ["s1"], types: ["t2"] }),
    );
    const head = ids(index, { limit: 12 }).map((id) => id.split(":")[0]);
    expect(new Set(head).size).toBe(3);
  });

  const filters: Filter[] = [
    {},
    { services: ["s1"] },
    { services: ["s0", "s2"] },
    { types: ["t1"] },
    { types: ["t0", "t2"] },
    { services: ["s1"], types: ["t2"] },
    { sinceMs: 1005, untilMs: 1020 },
    { services: ["s2"], sinceMs: 1005, untilMs: 1020 },
  ];

  test("paging concatenates to the full read for every filter shape", () => {
    const { index, rows } = fixture();
    for (const f of filters) {
      const full = ids(index, { ...f, limit: 1000 });
      expect(full).toEqual(expected(rows, f));
      for (const limit of [1, 7, 100]) {
        const walked = walk(index, f, limit);
        expect(walked).toEqual(full);
        expect(new Set(walked).size).toBe(walked.length);
      }
    }
  });

  test("a cursor inside a tied group returns the rest of the group, then older rows", () => {
    const { index, rows } = fixture();
    const all = expected(rows, {});
    const group = rows
      .filter((r) => r.m === 1010)
      .map((r) => r.id)
      .toSorted(compareDesc);
    const fifth = group[4] ?? "";
    const next = ids(index, { limit: 1000, after: { modifiedAt: 1010, id: fifth } });
    expect(next.slice(0, group.length - 5)).toEqual(group.slice(5));
    const firstOlder = all.find((id) => rows.find((r) => r.id === id)?.m === 1009);
    expect(next[group.length - 5]).toBe(firstOlder ?? "");
  });

  test("a cursor whose row was deleted still returns the rows after its position", () => {
    const { db, index, rows } = fixture();
    const all = expected(rows, {});
    const k = 100;
    const pos = rows.find((r) => r.id === all[k]);
    db.run("DELETE FROM item WHERE id = ?", [all[k] ?? ""]);
    const next = ids(index, {
      limit: 1000,
      after: { modifiedAt: pos?.m ?? 0, id: all[k] ?? "" },
    });
    expect(next).toEqual(all.slice(k + 1));
  });

  test("after composes with sinceMs and untilMs and its values are bound", () => {
    const { sql, vals } = buildItemListSql({
      sinceMs: 1005,
      untilMs: 1020,
      after: { modifiedAt: 1010, id: "s1:e0001" },
      limit: 5,
    });
    expect(sql).toContain("(modified_at, id) < (?, ?)");
    expect(vals).toEqual([1005, 1020, 1010, "s1:e0001", 5]);
    expect(sql).not.toContain("s1:e0001");
    expect(sql).not.toContain("1010");
  });

  test("a negation-shaped read (idInSql) and a point-in-time-shaped read are in the same total order", () => {
    const { index, rows } = fixture();
    const want = expected(rows, { types: ["t1"] });
    const idInSql = { sql: "SELECT id FROM item WHERE type = ?", vals: ["t1"] };
    expect(ids(index, { idInSql, limit: 1000 })).toEqual(want);
    expect(ids(index, { idInSql, at: { sql: "1 = 1", params: [] }, limit: 1000 })).toEqual(want);
  });
});

function plan(db: Database, p: ItemListQueryParams): string {
  const built = buildItemListSql(p);
  const rows = db.query(`EXPLAIN QUERY PLAN ${built.sql}`).all(...built.vals) as Array<{
    detail: string;
  }>;
  return rows.map((r) => r.detail.replaceAll("\r\n", "\n").replace(/\s+/g, " ").trim()).join(" ; ");
}

const CURSOR = { modifiedAt: 1010, id: "s1:e0100" };
const SORT = "USE TEMP B-TREE FOR LAST TERM OF ORDER BY";

function checkPlans(db: Database): void {
  const cases: Array<[ItemListQueryParams, string]> = [
    [{ limit: 50 }, `SCAN item USING INDEX idx_item_modified_at ; ${SORT}`],
    [
      { after: CURSOR, limit: 50 },
      `SEARCH item USING INDEX idx_item_modified_at (modified_at<?) ; ${SORT}`,
    ],
    [
      { sinceMs: 1005, untilMs: 1020, limit: 50 },
      `SEARCH item USING INDEX idx_item_modified_at (modified_at>? AND modified_at<?) ; ${SORT}`,
    ],
    [
      { sinceMs: 1005, untilMs: 1020, after: CURSOR, limit: 50 },
      `SEARCH item USING INDEX idx_item_modified_at (modified_at>? AND modified_at<?) ; ${SORT}`,
    ],
    [
      { services: ["s1"], types: ["t2"], limit: 50 },
      "SEARCH item USING INDEX idx_item_service_type_modified (service=? AND type=?)",
    ],
    [
      { services: ["s1"], types: ["t2"], after: CURSOR, limit: 50 },
      "SEARCH item USING INDEX idx_item_service_type_modified (service=? AND type=? AND (modified_at,id)<(?,?))",
    ],
  ];
  for (const [p, want] of cases) {
    const got = plan(db, p);
    expect(got).toBe(want);
    expect(got).not.toContain("MULTI-INDEX OR");
    expect(got).not.toContain("TEMP B-TREE FOR ORDER BY");
  }
}

describe("item list query plans", () => {
  test("the query plans use the expected index", () => {
    const { db } = fixture();
    db.run("ANALYZE");
    checkPlans(db);
  });

  test("the plans hold without ANALYZE", () => {
    const { db } = fixture();
    checkPlans(db);
  });
});
