import type { Database } from "bun:sqlite";
import { Database as SqliteDatabase } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";

import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import {
  CONSENT_HISTORY_PAGE_MAX,
  type ConsentHistoryQuery,
  consentHistorySql,
  readConsentHistory,
} from "./consent-history.ts";

let db: Database;

beforeEach(() => {
  db = new SqliteDatabase(":memory:");
  runIndexedSchemaMigrations(db, 114);
});

function insert(status: string, actionJson: string, timestamp = 1000, type = "file.write"): number {
  const r = db.run(
    "INSERT INTO audit_log (action_type, hitl_status, action_json, timestamp) VALUES (?, ?, ?, ?)",
    [type, status, actionJson, timestamp],
  );
  return Number(r.lastInsertRowid);
}

const executorJson = (source: unknown): string =>
  JSON.stringify({ action: { path: "/x" }, answerSource: source });

const read = (q: Partial<ConsentHistoryQuery> = {}): ReturnType<typeof readConsentHistory> =>
  readConsentHistory(db, { limit: CONSENT_HISTORY_PAGE_MAX, ...q });

describe("readConsentHistory", () => {
  test("returns approved, rejected and standing_approved rows and never not_required", () => {
    insert("approved", executorJson("human"));
    insert("rejected", executorJson("human"));
    insert("standing_approved", "{}");
    insert("not_required", executorJson("none"));
    const page = read();
    expect(page.decisions.map((d) => d.decision)).toEqual([
      "standing_approved",
      "rejected",
      "approved",
    ]);
  });

  test("each entry has exactly auditId, actionType, decision, answerSource and timestamp", () => {
    const id = insert("approved", executorJson("human"), 42, "email.send");
    const [entry] = read().decisions;
    expect(entry).toEqual({
      auditId: id,
      actionType: "email.send",
      decision: "approved",
      answerSource: "human",
      timestamp: 42,
    });
    expect(Object.keys(entry ?? {}).toSorted((a, b) => a.localeCompare(b))).toEqual([
      "actionType",
      "answerSource",
      "auditId",
      "decision",
      "timestamp",
    ]);
  });

  test("a sentinel in a row's payload appears nowhere in the result", () => {
    insert("approved", JSON.stringify({ action: { body: "SENTINEL-9f3" }, answerSource: "auto" }));
    const text = JSON.stringify(read());
    expect(text).not.toContain("SENTINEL-9f3");
    expect(text).not.toContain("action_json");
    expect(text).not.toContain("actionJson");
  });

  test("answerSource reads human, delegate and remote", () => {
    insert("approved", executorJson("remote"));
    insert("approved", executorJson("delegate"));
    insert("approved", executorJson("human"));
    expect(read().decisions.map((d) => d.answerSource)).toEqual(["human", "delegate", "remote"]);
  });

  test("answerSource is null for a missing key, none, an unknown string and a number", () => {
    insert("approved", "{}");
    insert("approved", executorJson("none"));
    insert("approved", executorJson("telepathy"));
    insert("approved", executorJson(7));
    expect(read().decisions.map((d) => d.answerSource)).toEqual([null, null, null, null]);
  });

  test("a row cut at the cap (…[truncated]) reads answerSource null and the page still returns", () => {
    insert("approved", `{"action":{"body":"${"x".repeat(50)}…[truncated]`);
    insert("approved", "not json at all");
    insert("approved", executorJson("human"));
    const page = read();
    expect(page.decisions.map((d) => d.answerSource)).toEqual(["human", null, null]);
  });

  test("a nested action.answerSource is not read", () => {
    insert("approved", JSON.stringify({ action: { answerSource: "human" } }));
    expect(read().decisions[0]?.answerSource).toBeNull();
  });

  test("newest first; a full page sets hasMore and nextCursor to the last auditId", () => {
    const ids = [1, 2, 3].map(() => insert("approved", "{}"));
    const page = read({ limit: 2 });
    expect(page.decisions.map((d) => d.auditId)).toEqual([ids[2] as number, ids[1] as number]);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toEqual({ id: ids[1] as number });
  });

  test("following nextCursor gives the next page with no overlap and no gap, and the last page has hasMore false and nextCursor null", () => {
    const ids = Array.from({ length: 5 }, () => insert("rejected", "{}"));
    const seen: number[] = [];
    let beforeId: number | undefined;
    let last: ReturnType<typeof readConsentHistory> | undefined;
    for (let guard = 0; guard < 10; guard++) {
      last = readConsentHistory(db, {
        limit: 2,
        ...(beforeId === undefined ? {} : { beforeId }),
      });
      seen.push(...last.decisions.map((d) => d.auditId));
      if (!last.hasMore) break;
      if (last.nextCursor === null) throw new Error("hasMore without a cursor");
      beforeId = last.nextCursor.id;
    }
    expect(seen).toEqual([...ids].reverse());
    expect(last?.hasMore).toBe(false);
    expect(last?.nextCursor).toBeNull();
  });

  test("an exactly full last page has hasMore false", () => {
    insert("approved", "{}");
    insert("approved", "{}");
    const page = read({ limit: 2 });
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeNull();
  });

  test("sinceMs and untilMs are inclusive", () => {
    for (const t of [99, 100, 150, 200, 201]) insert("approved", "{}", t);
    expect(
      read({ sinceMs: 100, untilMs: 200 })
        .decisions.map((d) => d.timestamp)
        .toSorted((a, b) => a - b),
    ).toEqual([100, 150, 200]);
  });

  test("decision narrows to one status", () => {
    insert("approved", "{}");
    insert("rejected", "{}");
    insert("standing_approved", "{}");
    expect(read({ decision: "rejected" }).decisions.map((d) => d.decision)).toEqual(["rejected"]);
  });

  test("the plan uses idx_audit_log_decision and no TEMP B-TREE for the plain, cursor, window and decision variants", () => {
    const variants: Partial<ConsentHistoryQuery>[] = [
      {},
      { beforeId: 50 },
      { sinceMs: 1, untilMs: 2 },
      { decision: "approved" },
      { beforeId: 50, sinceMs: 1, untilMs: 2, decision: "rejected" },
    ];
    for (const v of variants) {
      const sql = consentHistorySql(v.decision !== undefined);
      const params = v.decision === undefined ? [0, 1, 2, 3] : [0, 1, 2, v.decision, 3];
      const plan = db
        .query<{ detail: string }, (string | number)[]>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...params)
        .map((r) => r.detail)
        .join("\n");
      expect(plan).toContain("USING INDEX idx_audit_log_decision");
      expect(plan).not.toContain("TEMP B-TREE");
      expect(plan).not.toMatch(/\bSCAN audit_log\b/);
    }
  });

  test("the read writes nothing: audit_log's count and newest row_hash are unchanged", () => {
    insert("approved", executorJson("human"));
    const snap = (): unknown =>
      db
        .query(
          "SELECT COUNT(*) AS n, MAX(id) AS m, (SELECT row_hash FROM audit_log ORDER BY id DESC LIMIT 1) AS h FROM audit_log",
        )
        .get();
    const before = snap();
    read();
    read({ decision: "approved" });
    expect(snap()).toEqual(before);
  });
});
