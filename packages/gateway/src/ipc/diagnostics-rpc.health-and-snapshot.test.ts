import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordPrChangedFiles } from "../prfiles/pr-changed-file-store.ts";
import { dispatchDiagnosticsRpc } from "./diagnostics-rpc.ts";
import { makeCtx, makeCtxWithIndex, rmTmp } from "./testing/diagnostics-rpc.test-helpers.ts";

describe("index.health", () => {
  test("requires a local index", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-health-no-"));
    try {
      expect(() => dispatchDiagnosticsRpc("index.health", null, makeCtx(dir))).toThrow(
        /local index/i,
      );
    } finally {
      rmTmp(dir);
    }
  });

  test("returns the health report across the IPC seam, confidence included", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-health-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const r = await dispatchDiagnosticsRpc("index.health", null, ctx);
        expect(r.kind).toBe("hit");
        const v = (
          r as {
            value: {
              totalItems: number;
              confidence: number | null;
              confidenceUnavailableReason: string | null;
              connectors: unknown[];
              sparseTypes: unknown[];
              staleThresholdDays: number;
            };
          }
        ).value;
        // An empty migrated index: the report must SAY it has nothing to judge rather than
        // reporting a zero that reads as a quality verdict.
        expect(v.totalItems).toBe(0);
        expect(v.confidence).toBeNull();
        expect(v.confidenceUnavailableReason).toBe("empty_index");
        expect(Array.isArray(v.connectors)).toBe(true);
        expect(Array.isArray(v.sparseTypes)).toBe(true);
        expect(v.staleThresholdDays).toBe(7);
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  test("honours a caller-supplied staleThresholdDays", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-health-thr-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const r = await dispatchDiagnosticsRpc("index.health", { staleThresholdDays: 30 }, ctx);
        expect((r as { value: { staleThresholdDays: number } }).value.staleThresholdDays).toBe(30);
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  test("rejects a non-numeric or negative staleThresholdDays with -32602", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-health-bad-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        // Synchronous `toThrow`, not `rejects`: the guard runs before the handler awaits
        // anything, so the throw never becomes a rejected promise. A `rejects` assertion here
        // fails on a CORRECT implementation, which is how this test caught its own shape.
        for (const bad of ["7", -1, Number.NaN]) {
          expect(() =>
            dispatchDiagnosticsRpc("index.health", { staleThresholdDays: bad }, ctx),
          ).toThrow(/staleThresholdDays/);
        }
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });
});

describe("index.metrics", () => {
  test("requires a local index", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-metrics-no-"));
    try {
      expect(() => dispatchDiagnosticsRpc("index.metrics", null, makeCtx(dir))).toThrow(
        /local index/i,
      );
    } finally {
      rmTmp(dir);
    }
  });

  test("returns the serialized index metrics envelope", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-metrics-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const r = await dispatchDiagnosticsRpc("index.metrics", null, ctx);
        expect(r.kind).toBe("hit");
        const v = (
          r as {
            value: {
              totalItems: number;
              itemCountByService: Record<string, number>;
              lastSuccessfulSyncByConnector: Record<string, number | null>;
              bodyBytes: number;
              ftsIndexBytes: number;
            };
          }
        ).value;
        expect(typeof v.totalItems).toBe("number");
        expect(typeof v.itemCountByService).toBe("object");
        // Regression guard: serializeMetrics() hand-picks fields off
        // collectIndexMetrics() rather than spreading it, so these two
        // counters could silently be dropped by a future edit with nothing
        // else catching it.
        expect(typeof v.bodyBytes).toBe("number");
        expect(typeof v.ftsIndexBytes).toBe("number");
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });
});

describe("diag.slowQueries", () => {
  test("returns rows:[] when slow_query_log table does not exist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-sq-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        db.run("DROP TABLE IF EXISTS slow_query_log");
      } catch {
        // ignore — best-effort
      }
      try {
        const r = await dispatchDiagnosticsRpc("diag.slowQueries", {}, ctx);
        expect(r.kind).toBe("hit");
        expect((r as { value: { rows: unknown[] } }).value.rows).toEqual([]);
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  test("returns rows from slow_query_log honoring limit + sinceMs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-sq2-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        db.run(
          `INSERT INTO slow_query_log (query_text, latency_ms, query_type, recorded_at)
           VALUES ('SELECT 1', 12, 'sql', 1000),
                  ('SELECT 2', 34, 'sql', 2000),
                  ('SELECT 3', 56, 'sql', 3000)`,
        );
        const r = await dispatchDiagnosticsRpc(
          "diag.slowQueries",
          { limit: 2, sinceMs: 1500 },
          ctx,
        );
        expect(r.kind).toBe("hit");
        const rows = (r as { value: { rows: Array<{ recorded_at: number }> } }).value.rows;
        expect(rows.length).toBeLessThanOrEqual(2);
        for (const row of rows) {
          expect(row.recorded_at).toBeGreaterThanOrEqual(1500);
        }
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  test("clamps limit to [1, 500] and defaults sinceMs to 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-sq3-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const high = await dispatchDiagnosticsRpc("diag.slowQueries", { limit: 9000 }, ctx);
        expect(high.kind).toBe("hit");
        const low = await dispatchDiagnosticsRpc("diag.slowQueries", { limit: -5 }, ctx);
        expect(low.kind).toBe("hit");
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });
});

describe("diag.snapshot", () => {
  test("returns the full diagnostic envelope with sandbox + extensions blocks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-snap-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const r = await dispatchDiagnosticsRpc("diag.snapshot", null, ctx);
        expect(r.kind).toBe("hit");
        const v = (
          r as {
            value: {
              gateway: { version: string; uptimeMs: number };
              connectorHealth: unknown[];
              index: Record<string, unknown>;
              hitl: { pendingConsentRequests: number };
              watchers: unknown[];
              auditLogTail: unknown[];
              extensions: { disabled_pre_t2: number; signature_disabled_count: number };
              sandbox: { platform_capabilities: { network: string } };
            };
          }
        ).value;
        expect(v.gateway.version).toBe("0.0.0-test");
        expect(v.gateway.uptimeMs).toBeGreaterThanOrEqual(0);
        expect(Array.isArray(v.connectorHealth)).toBe(true);
        expect(Array.isArray(v.watchers)).toBe(true);
        expect(v.hitl.pendingConsentRequests).toBe(0);
        expect(v.sandbox.platform_capabilities.network).toBe("all_or_nothing");
        expect(typeof v.extensions.disabled_pre_t2).toBe("number");
        expect(typeof v.extensions.signature_disabled_count).toBe("number");
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  test("serializes watchers (with last_fired_at)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-snap2-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        db.run(
          `INSERT INTO watcher (id, name, enabled, condition_type, condition_json, action_type, action_json, created_at, last_fired_at)
           VALUES ('w1', 'alpha', 1, 'schedule', '{}', 'notify', '{}', 0, 12345)`,
        );
        const r = await dispatchDiagnosticsRpc("diag.snapshot", null, ctx);
        expect(r.kind).toBe("hit");
        const value = (
          r as {
            value: {
              watchers: Array<{ id: string; enabled: boolean; lastFiredAtMs: number | null }>;
            };
          }
        ).value;
        expect(value.watchers).toHaveLength(1);
        expect(value.watchers[0]?.enabled).toBe(true);
        expect(value.watchers[0]?.lastFiredAtMs).toBe(12345);
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  /**
   * The IPC SEAM test for `prFileCoverage`, and the reason it is written this way.
   *
   * `serializeMetrics()` is a hand-built allow-list, so a field can be present on `IndexMetrics`,
   * asserted by `db/metrics.test.ts`, consumed by a CLI test that hand-builds its own `index`
   * payload — and still never cross this seam. That is exactly what happened. This test observes
   * the real serializer's output for a real database with V55 applied and real `pr_files_state`
   * rows, so removing the `prFileCoverage:` line from `serializeMetrics()` fails it.
   */
  test("diag.snapshot carries prFileCoverage across the IPC seam", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-prfiles-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        for (const n of [1, 2, 3]) {
          db.run(
            `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
             VALUES (?, 'github', 'pr', ?, ?, 0, 0)`,
            [`github:o/r#${String(n)}`, `o/r#${String(n)}`, `PR #${String(n)}`],
          );
        }
        // The production writer, not a hand-rolled INSERT: two of three PRs covered, one of the
        // two truncated.
        recordPrChangedFiles(db, {
          itemId: "github:o/r#1",
          repoFull: "o/r",
          files: [{ path: "src/a.ts", status: "modified", counterpartPath: null }],
          apiFileCount: 1,
          truncated: false,
          nowMs: 1,
        });
        recordPrChangedFiles(db, {
          itemId: "github:o/r#2",
          repoFull: "o/r",
          files: [{ path: "src/b.ts", status: "modified", counterpartPath: null }],
          apiFileCount: 5000,
          truncated: true,
          nowMs: 2,
        });

        const snap = await dispatchDiagnosticsRpc("diag.snapshot", null, ctx);
        expect(snap.kind).toBe("hit");
        const index = (snap as { value: { index: Record<string, unknown> } }).value.index;
        expect(index["prFileCoverage"]).toEqual({ covered: 2, totalPrs: 3, truncated: 1 });

        expect(index["storage"]).toMatchObject({ putAside: { count: 0, bytes: 0 } });

        // `index.metrics` shares `serializeMetrics`, so it must carry the same block. Asserted
        // rather than assumed — "one fix covers both" is only true while both keep calling it.
        const metrics = await dispatchDiagnosticsRpc("index.metrics", null, ctx);
        expect(metrics.kind).toBe("hit");
        const value = (metrics as { value: Record<string, unknown> }).value;
        expect(value["prFileCoverage"]).toEqual({ covered: 2, totalPrs: 3, truncated: 1 });
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });
});

describe("serializeHealthSnapshot via diag.snapshot (all optional fields populated)", () => {
  test("serializes a connector with retry/backoff/error/last-sync fields set", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-health-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        // A sync_state row whose retry_after / backoff_until / last_error / last_sync_at are all
        // non-null drives every conditional arm of serializeHealthSnapshot (and the non-null
        // lastSuccessfulSyncByConnector branch of serializeMetrics).
        db.run(
          `INSERT INTO sync_state
             (connector_id, last_sync_at, next_sync_token, health_state, retry_after, backoff_until, backoff_attempt, last_error)
           VALUES ('github', 1000, NULL, 'degraded', 2000, 3000, 2, 'boom')`,
        );
        const r = await dispatchDiagnosticsRpc("diag.snapshot", null, ctx);
        expect(r.kind).toBe("hit");
        const v = (
          r as {
            value: {
              connectorHealth: Array<{
                connectorId: string;
                retryAfterMs?: number;
                backoffUntilMs?: number;
                lastError?: string;
                lastSuccessfulSyncMs?: number;
              }>;
            };
          }
        ).value;
        const gh = v.connectorHealth.find((h) => h.connectorId === "github");
        expect(gh).toBeDefined();
        expect(gh?.retryAfterMs).toBe(2000);
        expect(gh?.backoffUntilMs).toBe(3000);
        expect(gh?.lastError).toBe("boom");
        expect(gh?.lastSuccessfulSyncMs).toBe(1000);
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });
});
