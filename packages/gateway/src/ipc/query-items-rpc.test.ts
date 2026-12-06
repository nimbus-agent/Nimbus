import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { upsertGraphEntity, upsertGraphRelation } from "../graph/relationship-graph.ts";
import { LocalIndex } from "../index/local-index.ts";
import { compareDesc } from "../testing/compare-desc.ts";
import { type DiagnosticsRpcContext, dispatchDiagnosticsRpc } from "./diagnostics-rpc.ts";
import { DiagnosticsRpcError } from "./diagnostics-rpc-error.ts";
import { rpcIndexQueryItems } from "./query-items-rpc.ts";

type Cursor = { modifiedAt: number; indexPrimaryKey: string };
type Item = { indexPrimaryKey: string; modifiedAt: number };
type Page = {
  items: Item[];
  meta: { limit: number; total: number };
  hasMore: boolean;
  nextCursor: Cursor | null;
  explain?: { sql: string; params: unknown[] };
};

const SERVICES = ["github", "slack", "jira"] as const;
const TYPES = ["pr", "message", "issue"] as const;

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

function insertRow(db: Database, id: string, service: string, type: string, m: number): void {
  db.run(
    "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [id, service, type, id, id, m, 1],
  );
}

function fixture(): { db: Database; index: LocalIndex } {
  const db = createMemoryIndexDb();
  dbs.push(db);
  const rows: { id: string; service: string; type: string; m: number }[] = [];
  for (let i = 0; i < 250; i += 1) {
    const service = SERVICES[i % 3] as string;
    rows.push({
      id: `${service}:x${String(i).padStart(4, "0")}`,
      service,
      type: TYPES[Math.floor(i / 3) % 3] as string,
      m: 1000 + Math.floor(i / 8),
    });
  }
  // Deterministic shuffle (stride 7 is coprime with 250) so rowid order is not id order.
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[(i * 7) % rows.length] as (typeof rows)[number];
    insertRow(db, r.id, r.service, r.type, r.m);
  }
  return { db, index: new LocalIndex(db) };
}

function page(index: LocalIndex, params: Record<string, unknown>): Page {
  return rpcIndexQueryItems(params, index) as Page;
}

function walk(
  index: LocalIndex,
  params: Record<string, unknown>,
  limit: number,
  from?: Cursor | null,
): Item[] {
  const out: Item[] = [];
  let cursor: Cursor | null = from ?? null;
  for (let guard = 0; guard < 1000; guard += 1) {
    const p = page(index, { ...params, limit, cursor });
    out.push(...p.items);
    if (p.nextCursor === null) return out;
    cursor = p.nextCursor;
  }
  throw new Error("walk did not terminate within 1000 pages");
}

function lastPageOf(index: LocalIndex, params: Record<string, unknown>, limit: number): Page {
  let cursor: Cursor | null = null;
  for (let guard = 0; guard < 1000; guard += 1) {
    const p: Page = page(index, { ...params, limit, cursor });
    if (p.nextCursor === null) return p;
    cursor = p.nextCursor;
  }
  throw new Error("walk did not terminate within 1000 pages");
}

const keys = (items: readonly Item[]): string[] => items.map((i) => i.indexPrimaryKey);

describe("index.queryItems result shape and paging", () => {
  test("a call without a cursor returns items, meta, hasMore and nextCursor", () => {
    const { index } = fixture();
    const v = page(index, {});
    expect(v.items).toHaveLength(50);
    expect(v.meta).toEqual({ limit: 50, total: 50 });
    expect(v.hasMore).toBe(true);
    const fiftieth = v.items[49] as Item;
    expect(v.nextCursor).toEqual({
      modifiedAt: fiftieth.modifiedAt,
      indexPrimaryKey: fiftieth.indexPrimaryKey,
    });
    expect(keys(v.items)).toEqual(keys(page(index, { limit: 1000 }).items).slice(0, 50));
    expect(Object.keys(v).toSorted((a, b) => a.localeCompare(b))).toEqual([
      "hasMore",
      "items",
      "meta",
      "nextCursor",
    ]);
  });

  test("limit keeps its clamp and default", () => {
    const { index } = fixture();
    expect(page(index, { limit: 5000 }).meta.limit).toBe(1000);
    expect(page(index, { limit: 0 }).meta.limit).toBe(1);
    expect(page(index, { limit: "7" }).meta.limit).toBe(50);
  });

  const filters: Record<string, unknown>[] = [
    {},
    { services: ["slack"] },
    { types: ["pr", "issue"] },
    { services: ["github"], types: ["pr"] },
    { sinceMs: 1005, untilMs: 1025 },
  ];
  for (const filter of filters) {
    for (const limit of [1, 7, 100]) {
      test(`passing nextCursor back walks every row once: ${JSON.stringify(filter)} at ${limit}`, () => {
        const { index } = fixture();
        const all = keys(page(index, { ...filter, limit: 1000 }).items);
        const walked = keys(walk(index, filter, limit));
        expect(walked).toEqual(all);
        expect(new Set(walked).size).toBe(walked.length);
        const lastPage = lastPageOf(index, filter, limit);
        expect(lastPage.hasMore).toBe(false);
        expect(lastPage.nextCursor).toBeNull();
      });
    }
  }

  test("a page of exactly limit rows with nothing after it has hasMore false", () => {
    const { index } = fixture();
    const v = page(index, { services: ["github"], types: ["pr"], limit: 1000 });
    const n = v.items.length;
    const exact = page(index, { services: ["github"], types: ["pr"], limit: n });
    expect(exact.items).toHaveLength(n);
    expect(exact.hasMore).toBe(false);
    expect(exact.nextCursor).toBeNull();
  });

  test("an empty result has nextCursor null", () => {
    const { index } = fixture();
    const v = page(index, { services: ["nope"] });
    expect(v.items).toEqual([]);
    expect(v.hasMore).toBe(false);
    expect(v.nextCursor).toBeNull();
  });

  test("cursor: null is the first page", () => {
    const { index } = fixture();
    expect(page(index, { cursor: null })).toEqual(page(index, {}));
  });

  test("a row inserted above the cursor between pages is not returned; one inserted below it is", () => {
    const { db, index } = fixture();
    const first = page(index, { limit: 10 });
    const cursor = first.nextCursor as Cursor;
    insertRow(db, "github:newer", "github", "pr", cursor.modifiedAt + 500);
    insertRow(db, "github:older", "github", "pr", 1);
    const rest = keys(walk(index, {}, 10, cursor));
    expect(rest).toContain("github:older");
    expect(rest).not.toContain("github:newer");
  });

  test("a row whose modified_at moves later between pages is not returned again", () => {
    const { db, index } = fixture();
    const first = page(index, { limit: 10 });
    const moved = (first.items[3] as Item).indexPrimaryKey;
    db.run("UPDATE item SET modified_at = 99999 WHERE id = ?", [moved]);
    const rest = keys(walk(index, {}, 10, first.nextCursor));
    expect(rest).not.toContain(moved);
  });

  test("a row whose modified_at moves earlier than the cursor is returned twice", () => {
    const { db, index } = fixture();
    const first = page(index, { limit: 10 });
    const moved = (first.items[3] as Item).indexPrimaryKey;
    db.run("UPDATE item SET modified_at = 1 WHERE id = ?", [moved]);
    const rest = keys(walk(index, {}, 10, first.nextCursor));
    expect(rest).toContain(moved);
  });

  test("a modifiedAt with a fraction round-trips", () => {
    const { db, index } = fixture();
    insertRow(db, "github:frac", "github", "pr", 1500.5);
    insertRow(db, "github:fracb", "github", "pr", 1500);
    const v = page(index, {
      limit: 1,
      cursor: { modifiedAt: 1600, indexPrimaryKey: "zzz:top" },
      sinceMs: 1400,
    });
    expect(v.items[0]).toMatchObject({ indexPrimaryKey: "github:frac", modifiedAt: 1500.5 });
    expect(v.nextCursor).toEqual({ modifiedAt: 1500.5, indexPrimaryKey: "github:frac" });
    const next = page(index, { limit: 1, cursor: v.nextCursor, sinceMs: 1400 });
    expect((next.items[0] as Item).indexPrimaryKey).not.toBe("github:frac");
    expect((next.items[0] as Item).modifiedAt).toBeLessThanOrEqual(1500.5);
  });

  test("the point-in-time and negation results have no hasMore or nextCursor key", () => {
    const { db, index } = fixture();
    const atIso = "2026-01-01T00:00:01Z";
    const at = rpcIndexQueryItems({ at: atIso, services: ["slack"] }, index) as {
      items?: unknown[];
      asOf?: { atMs?: number };
    };
    expect(Array.isArray(at.items)).toBe(true);
    expect(at.items?.length).toBeGreaterThan(0);
    expect(at.asOf?.atMs).toBe(Date.parse(atIso));
    expect("hasMore" in at).toBe(false);
    expect("nextCursor" in at).toBe(false);

    insertRow(db, "github:dep-bad", "github", "deployment", 1050);
    insertRow(db, "github:dep-clean", "github", "deployment", 1060);
    const badDep = upsertGraphEntity(db, {
      type: "deployment",
      externalId: "github:dep-bad",
      label: "dep-bad",
    });
    const inc = upsertGraphEntity(db, {
      type: "incident",
      externalId: "pagerduty:inc-1",
      label: "inc-1",
    });
    upsertGraphRelation(db, badDep, inc, "correlates_with", 0);
    upsertGraphEntity(db, {
      type: "deployment",
      externalId: "github:dep-clean",
      label: "dep-clean",
    });

    const neg = rpcIndexQueryItems({ noDownstreamIncident: true }, index) as {
      items?: unknown[];
    };
    expect(Array.isArray(neg.items)).toBe(true);
    expect(neg.items?.length).toBeGreaterThan(0);
    expect("hasMore" in neg).toBe(false);
    expect("nextCursor" in neg).toBe(false);
  });

  test("explain shows the predicate, the tiebreak and limit + 1", () => {
    const { index } = fixture();
    const v = page(index, {
      limit: 5,
      cursor: { modifiedAt: 1010, indexPrimaryKey: "slack:x0081" },
      explain: true,
    });
    expect(v.explain?.sql).toContain("(modified_at, id) < (?, ?)");
    expect(v.explain?.sql).toContain("ORDER BY modified_at DESC, id DESC LIMIT ?");
    expect(v.explain?.params.slice(-3)).toEqual([1010, "slack:x0081", 6]);
    expect(page(index, { limit: 5, explain: true }).explain?.params).toEqual([6]);
  });

  test("a row whose modified_at holds TEXT is an internal error, never a cursor", () => {
    for (const badValue of ["abc", "0x10"]) {
      const { db, index } = fixture();
      db.run("UPDATE item SET modified_at = ? WHERE id = 'github:x0000'", [badValue]);
      let err: unknown;
      try {
        page(index, { limit: 1 });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(DiagnosticsRpcError);
      expect((err as DiagnosticsRpcError).rpcCode).toBe(-32603);
    }
  });

  test("tied rows come back in id DESC order", () => {
    const { index } = fixture();
    const tied = page(index, { limit: 1000 }).items.filter((i) => i.modifiedAt === 1010);
    expect(keys(tied)).toEqual(keys(tied).toSorted(compareDesc));
  });

  test("the index.queryItems arm still answers -32603 with no local index, and -32602 for invalid params first", async () => {
    const ctx = {
      dataDir: "x",
      configDir: "x",
      consent: { pendingCount: () => 0 } as never,
      gatewayVersion: "0.0.0-test",
      startedAtMs: Date.now(),
    } as DiagnosticsRpcContext;
    let err: unknown;
    try {
      await dispatchDiagnosticsRpc("index.queryItems", {}, ctx);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(DiagnosticsRpcError);
    expect((err as DiagnosticsRpcError).rpcCode).toBe(-32603);

    let invalidErr: unknown;
    try {
      await dispatchDiagnosticsRpc(
        "index.queryItems",
        { cursor: { modifiedAt: "bad", indexPrimaryKey: "x" } },
        ctx,
      );
    } catch (e) {
      invalidErr = e;
    }
    expect(invalidErr).toBeInstanceOf(DiagnosticsRpcError);
    expect((invalidErr as DiagnosticsRpcError).rpcCode).toBe(-32602);
  });
});
