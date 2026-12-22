import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  computeLatencyPercentilesMs,
  LatencyRingBuffer,
  latencyRingBuffer,
  readLatencyPercentilesFromDb,
  startLatencyFlushScheduler,
} from "./latency-ring-buffer.ts";
import {
  countRows,
  createLatencyTable,
  FIXED_NOW,
  fixedClock,
} from "./testing/latency-ring-buffer.test-helpers.ts";
import { dbRun } from "./write.ts";

// ─── LatencyRingBuffer ────────────────────────────────────────────────────────

describe("LatencyRingBuffer.push + drainOrdered", () => {
  test("empty buffer returns empty array and clears dirty flag", () => {
    const buf = new LatencyRingBuffer();
    expect(buf.isDirty()).toBe(false);
    const out = buf.drainOrdered();
    expect(out).toEqual([]);
    expect(buf.isDirty()).toBe(false);
  });

  test("push marks buffer dirty", () => {
    const buf = new LatencyRingBuffer();
    buf.push({ latencyMs: 10, queryType: "sql", recordedAt: 1 });
    expect(buf.isDirty()).toBe(true);
  });

  test("drainOrdered returns items in insertion order (FIFO)", () => {
    const buf = new LatencyRingBuffer();
    const s1 = { latencyMs: 10, queryType: "sql" as const, recordedAt: 1 };
    const s2 = { latencyMs: 20, queryType: "fts" as const, recordedAt: 2 };
    const s3 = { latencyMs: 30, queryType: "vector" as const, recordedAt: 3 };
    buf.push(s1, s2, s3);
    const out = buf.drainOrdered();
    expect(out).toHaveLength(3);
    expect(out[0]).toEqual(s1);
    expect(out[1]).toEqual(s2);
    expect(out[2]).toEqual(s3);
  });

  test("drainOrdered clears the buffer so next drain is empty", () => {
    const buf = new LatencyRingBuffer();
    buf.push({ latencyMs: 5, queryType: "hybrid", recordedAt: 1 });
    buf.drainOrdered();
    expect(buf.isDirty()).toBe(false);
    expect(buf.drainOrdered()).toEqual([]);
  });

  test("drainOrdered resets dirty to false", () => {
    const buf = new LatencyRingBuffer();
    buf.push({ latencyMs: 1, queryType: "sql", recordedAt: 1 });
    buf.drainOrdered();
    expect(buf.isDirty()).toBe(false);
  });
});

describe("LatencyRingBuffer.snapshotOrdered", () => {
  test("empty buffer returns empty snapshot", () => {
    const buf = new LatencyRingBuffer();
    expect(buf.snapshotOrdered()).toEqual([]);
  });

  test("snapshot preserves items without draining", () => {
    const buf = new LatencyRingBuffer();
    const s1 = { latencyMs: 10, queryType: "sql" as const, recordedAt: 1 };
    const s2 = { latencyMs: 20, queryType: "fts" as const, recordedAt: 2 };
    buf.push(s1, s2);
    const snap = buf.snapshotOrdered();
    expect(snap).toHaveLength(2);
    expect(snap[0]).toEqual(s1);
    expect(snap[1]).toEqual(s2);
    // buffer is still intact
    expect(buf.snapshotOrdered()).toHaveLength(2);
    expect(buf.isDirty()).toBe(true);
  });

  test("snapshot after drain returns empty", () => {
    const buf = new LatencyRingBuffer();
    buf.push({ latencyMs: 5, queryType: "sql", recordedAt: 1 });
    buf.drainOrdered();
    expect(buf.snapshotOrdered()).toEqual([]);
  });

  test("push variadic multiple samples at once", () => {
    const buf = new LatencyRingBuffer();
    buf.push(
      { latencyMs: 1, queryType: "sql", recordedAt: 1 },
      { latencyMs: 2, queryType: "fts", recordedAt: 2 },
      { latencyMs: 3, queryType: "vector", recordedAt: 3 },
    );
    expect(buf.snapshotOrdered()).toHaveLength(3);
  });
});

// ─── computeLatencyPercentilesMs ─────────────────────────────────────────────

describe("computeLatencyPercentilesMs", () => {
  test("empty samples returns all zeros", () => {
    expect(computeLatencyPercentilesMs([])).toEqual({ p50Ms: 0, p95Ms: 0, p99Ms: 0 });
  });

  test("single sample returns that value for all percentiles", () => {
    const s = { latencyMs: 42, queryType: "sql" as const, recordedAt: 1 };
    const result = computeLatencyPercentilesMs([s]);
    expect(result.p50Ms).toBe(42);
    expect(result.p95Ms).toBe(42);
    expect(result.p99Ms).toBe(42);
  });

  test("two equal samples", () => {
    const s = { latencyMs: 100, queryType: "sql" as const, recordedAt: 1 };
    const result = computeLatencyPercentilesMs([s, s]);
    expect(result.p50Ms).toBe(100);
    expect(result.p95Ms).toBe(100);
    expect(result.p99Ms).toBe(100);
  });

  test("known distribution — exact p50/p95/p99", () => {
    // 100 samples: 1..100
    const samples = Array.from({ length: 100 }, (_, i) => ({
      latencyMs: i + 1,
      queryType: "sql" as const,
      recordedAt: i,
    }));
    const result = computeLatencyPercentilesMs(samples);
    // sorted[49] = 50, sorted[94] = 95, sorted[98] = 99 (0-indexed 0..99)
    expect(result.p50Ms).toBe(50.5); // interpolated midpoint
    expect(result.p95Ms).toBeCloseTo(95.05, 5);
    expect(result.p99Ms).toBeCloseTo(99.01, 5);
  });

  test("unsorted inputs are sorted before percentile calculation", () => {
    const samples = [
      { latencyMs: 300, queryType: "sql" as const, recordedAt: 1 },
      { latencyMs: 100, queryType: "sql" as const, recordedAt: 2 },
      { latencyMs: 200, queryType: "sql" as const, recordedAt: 3 },
    ];
    const result = computeLatencyPercentilesMs(samples);
    // p50 of [100,200,300] at 0.5 → idx=1.0, lo=hi=1 → 200
    expect(result.p50Ms).toBe(200);
  });
});

// ─── readLatencyPercentilesFromDb ─────────────────────────────────────────────

describe("readLatencyPercentilesFromDb", () => {
  test("table absent: returns all zeros", () => {
    const db = new Database(":memory:");
    const result = readLatencyPercentilesFromDb(db, fixedClock);
    expect(result).toEqual({ p50Ms: 0, p95Ms: 0, p99Ms: 0 });
    db.close();
  });

  test("table present but empty: returns all zeros", () => {
    const db = new Database(":memory:");
    createLatencyTable(db);
    const result = readLatencyPercentilesFromDb(db, fixedClock);
    expect(result).toEqual({ p50Ms: 0, p95Ms: 0, p99Ms: 0 });
    db.close();
  });

  test("rows within retention window: returns correct percentiles", () => {
    const db = new Database(":memory:");
    createLatencyTable(db);

    // Insert rows within the retention window (FIXED_NOW - 1h)
    for (let i = 1; i <= 10; i += 1) {
      dbRun(
        db,
        "INSERT INTO query_latency_log (latency_ms, query_type, recorded_at) VALUES (?, ?, ?)",
        [i * 10, "sql", FIXED_NOW - 3600000],
      );
    }

    const result = readLatencyPercentilesFromDb(db, fixedClock);
    expect(result.p50Ms).toBeGreaterThan(0);
    expect(result.p95Ms).toBeGreaterThanOrEqual(result.p50Ms);
    expect(result.p99Ms).toBeGreaterThanOrEqual(result.p95Ms);
    db.close();
  });

  test("rows outside retention window are excluded", () => {
    const db = new Database(":memory:");
    createLatencyTable(db);
    const LATENCY_RETENTION_MS = 24 * 60 * 60 * 1000;

    // Insert rows older than retention window
    dbRun(
      db,
      "INSERT INTO query_latency_log (latency_ms, query_type, recorded_at) VALUES (?, ?, ?)",
      [999, "sql", FIXED_NOW - LATENCY_RETENTION_MS - 1],
    );

    const result = readLatencyPercentilesFromDb(db, fixedClock);
    expect(result).toEqual({ p50Ms: 0, p95Ms: 0, p99Ms: 0 });
    db.close();
  });
});

// ─── startLatencyFlushScheduler ──────────────────────────────────────────────

describe("startLatencyFlushScheduler", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    createLatencyTable(db);
    // Drain the module singleton before each test to avoid cross-test bleed
    latencyRingBuffer.drainOrdered();
  });

  afterEach(() => {
    db.close();
  });

  test("stop() calls flushLatencyBuffer and cleans up signal handlers", () => {
    const sigTermListenersBefore = process.listenerCount("SIGTERM");
    const sigIntListenersBefore = process.listenerCount("SIGINT");

    // Use a real recent timestamp so the DELETE cutoff (real Date.now()) does not prune it.
    latencyRingBuffer.push({ latencyMs: 42, queryType: "sql", recordedAt: Date.now() - 100 });

    const scheduler = startLatencyFlushScheduler(db);

    // Listeners should have been added
    expect(process.listenerCount("SIGTERM")).toBe(sigTermListenersBefore + 1);
    expect(process.listenerCount("SIGINT")).toBe(sigIntListenersBefore + 1);

    scheduler.stop();

    // Listeners should have been removed
    expect(process.listenerCount("SIGTERM")).toBe(sigTermListenersBefore);
    expect(process.listenerCount("SIGINT")).toBe(sigIntListenersBefore);

    // The flush on stop should have inserted the sample
    expect(countRows(db, "query_latency_log")).toBe(1);
  });

  test("stop() is idempotent: second stop does not throw", () => {
    const scheduler = startLatencyFlushScheduler(db);
    scheduler.stop();
    expect(() => scheduler.stop()).not.toThrow();
  });
});
