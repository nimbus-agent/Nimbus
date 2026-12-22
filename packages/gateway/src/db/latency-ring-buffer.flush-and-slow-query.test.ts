import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SLOW_QUERY_THRESHOLD_MS,
  flushLatencyBuffer,
  LatencyRingBuffer,
  recordSlowQuery,
} from "./latency-ring-buffer.ts";
import {
  countRows,
  createLatencyTable,
  FIXED_NOW,
  fixedClock,
} from "./testing/latency-ring-buffer.test-helpers.ts";
import { dbRun } from "./write.ts";

function createSlowQueryTable(db: Database): void {
  db.exec(`
    CREATE TABLE slow_query_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      query_text TEXT,
      latency_ms INTEGER NOT NULL,
      query_type TEXT NOT NULL,
      recorded_at INTEGER NOT NULL
    )
  `);
}

// ─── flushLatencyBuffer ───────────────────────────────────────────────────────

describe("flushLatencyBuffer", () => {
  test("query_latency_log table absent: drains buffer and returns without inserting", () => {
    const db = new Database(":memory:");
    const buf = new LatencyRingBuffer();
    buf.push({ latencyMs: 10, queryType: "sql", recordedAt: FIXED_NOW - 100 });
    expect(buf.isDirty()).toBe(true);

    flushLatencyBuffer(db, buf, fixedClock);

    // buffer was drained
    expect(buf.drainOrdered()).toEqual([]);
    expect(buf.isDirty()).toBe(false);
    db.close();
  });

  test("empty buffer with table present: returns early without touching DB", () => {
    const db = new Database(":memory:");
    createLatencyTable(db);
    const buf = new LatencyRingBuffer();
    // push then drain to empty it
    buf.drainOrdered();

    flushLatencyBuffer(db, buf, fixedClock);

    expect(countRows(db, "query_latency_log")).toBe(0);
    db.close();
  });

  test("inserts samples into query_latency_log when table present", () => {
    const db = new Database(":memory:");
    createLatencyTable(db);
    const buf = new LatencyRingBuffer();
    buf.push(
      { latencyMs: 10, queryType: "sql", recordedAt: FIXED_NOW - 1000 },
      { latencyMs: 20, queryType: "fts", recordedAt: FIXED_NOW - 2000 },
    );

    flushLatencyBuffer(db, buf, fixedClock);

    expect(countRows(db, "query_latency_log")).toBe(2);
    db.close();
  });

  test("slow_query_log absent (line 148 FALSE arm): no error, only latency table cleaned", () => {
    const db = new Database(":memory:");
    // Only create query_latency_log — NOT slow_query_log
    createLatencyTable(db);
    const buf = new LatencyRingBuffer();
    buf.push({ latencyMs: 50, queryType: "sql", recordedAt: FIXED_NOW - 100 });

    // Should not throw even though slow_query_log is absent
    expect(() => flushLatencyBuffer(db, buf, fixedClock)).not.toThrow();
    expect(countRows(db, "query_latency_log")).toBe(1);
    db.close();
  });

  test("slow_query_log present (line 148 TRUE arm): DELETE runs on slow_query_log", () => {
    const db = new Database(":memory:");
    createLatencyTable(db);
    createSlowQueryTable(db);

    // Insert an old slow-query row that should be pruned
    const SLOW_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
    const oldRecordedAt = FIXED_NOW - SLOW_RETENTION_MS - 1;
    dbRun(
      db,
      "INSERT INTO slow_query_log (query_text, latency_ms, query_type, recorded_at) VALUES (?, ?, ?, ?)",
      ["q", 600, "sql", oldRecordedAt],
    );
    expect(countRows(db, "slow_query_log")).toBe(1);

    const buf = new LatencyRingBuffer();
    buf.push({ latencyMs: 100, queryType: "sql", recordedAt: FIXED_NOW - 100 });

    flushLatencyBuffer(db, buf, fixedClock);

    // Old slow query row must have been pruned
    expect(countRows(db, "slow_query_log")).toBe(0);
    db.close();
  });

  test("old latency rows are deleted by cutoff", () => {
    const db = new Database(":memory:");
    createLatencyTable(db);

    // Insert a row that is older than LATENCY_RETENTION_MS (24h)
    const LATENCY_RETENTION_MS = 24 * 60 * 60 * 1000;
    const oldRecordedAt = FIXED_NOW - LATENCY_RETENTION_MS - 1;
    dbRun(
      db,
      "INSERT INTO query_latency_log (latency_ms, query_type, recorded_at) VALUES (?, ?, ?)",
      [100, "sql", oldRecordedAt],
    );
    expect(countRows(db, "query_latency_log")).toBe(1);

    const buf = new LatencyRingBuffer();
    // Push a new sample to trigger the flush (non-empty batch)
    buf.push({ latencyMs: 50, queryType: "sql", recordedAt: FIXED_NOW });

    flushLatencyBuffer(db, buf, fixedClock);

    // The new sample was inserted (1) but old one deleted (1), net = 1
    const rows = db.query("SELECT recorded_at FROM query_latency_log").all() as Array<{
      recorded_at: number;
    }>;
    expect(rows.every((r) => r.recorded_at >= FIXED_NOW - LATENCY_RETENTION_MS)).toBe(true);
    db.close();
  });

  test("large batch (>200 samples) uses chunking", () => {
    const db = new Database(":memory:");
    createLatencyTable(db);
    const buf = new LatencyRingBuffer();
    for (let i = 0; i < 250; i += 1) {
      buf.push({ latencyMs: i, queryType: "sql", recordedAt: FIXED_NOW - i });
    }

    flushLatencyBuffer(db, buf, fixedClock);

    expect(countRows(db, "query_latency_log")).toBe(250);
    db.close();
  });
});

// ─── recordSlowQuery ──────────────────────────────────────────────────────────

describe("recordSlowQuery", () => {
  test("below threshold: returns without inserting", () => {
    const db = new Database(":memory:");
    createSlowQueryTable(db);

    recordSlowQuery(db, {
      queryText: "SELECT 1",
      latencyMs: 100,
      queryType: "sql",
      recordedAt: FIXED_NOW,
      thresholdMs: 500,
    });

    expect(countRows(db, "slow_query_log")).toBe(0);
    db.close();
  });

  test("table absent: returns without error", () => {
    const db = new Database(":memory:");
    // No slow_query_log table

    expect(() =>
      recordSlowQuery(db, {
        queryText: "SELECT 1",
        latencyMs: 1000,
        queryType: "sql",
        recordedAt: FIXED_NOW,
        thresholdMs: 500,
      }),
    ).not.toThrow();
    db.close();
  });

  test("above threshold with table present: inserts row", () => {
    const db = new Database(":memory:");
    createSlowQueryTable(db);

    recordSlowQuery(db, {
      queryText: "SELECT expensive",
      latencyMs: 1000,
      queryType: "fts",
      recordedAt: FIXED_NOW,
      thresholdMs: DEFAULT_SLOW_QUERY_THRESHOLD_MS,
    });

    expect(countRows(db, "slow_query_log")).toBe(1);
    const row = db.query("SELECT * FROM slow_query_log").get() as {
      query_text: string;
      latency_ms: number;
      query_type: string;
    };
    expect(row.query_text).toBe("SELECT expensive");
    expect(row.latency_ms).toBe(1000);
    expect(row.query_type).toBe("fts");
    db.close();
  });

  test("null queryText is stored as null", () => {
    const db = new Database(":memory:");
    createSlowQueryTable(db);

    recordSlowQuery(db, {
      queryText: null,
      latencyMs: 600,
      queryType: "sql",
      recordedAt: FIXED_NOW,
      thresholdMs: 500,
    });

    const row = db.query("SELECT query_text FROM slow_query_log").get() as {
      query_text: string | null;
    };
    expect(row.query_text).toBeNull();
    db.close();
  });

  test("exactly at threshold: inserts (latencyMs >= thresholdMs)", () => {
    const db = new Database(":memory:");
    createSlowQueryTable(db);

    recordSlowQuery(db, {
      queryText: "q",
      latencyMs: 500,
      queryType: "sql",
      recordedAt: FIXED_NOW,
      thresholdMs: 500,
    });

    expect(countRows(db, "slow_query_log")).toBe(1);
    db.close();
  });
});
