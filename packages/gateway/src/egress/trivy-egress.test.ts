import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { recordTrivyDbEgress, TRIVY_DB_EGRESS_SUMMARY } from "./trivy-egress.ts";

type LedgerRow = {
  source_type: string;
  source_id: string | null;
  destination: string;
  method: string;
  hitl_status: string;
  result_status: string;
  row_hash: string;
  payload_summary: string;
  timestamp: number;
};

describe("recordTrivyDbEgress (Phase 12 slice 3, T5)", () => {
  test("appends one sync row: destination trivy, method trivy.db.download, the fixed summary", () => {
    const db = new Database(":memory:");
    try {
      runIndexedSchemaMigrations(db, 71);
      const { rowHash } = recordTrivyDbEgress(db, { runId: "0123456789abcdef", now: 7 });
      const rows = db.query("SELECT * FROM egress_ledger").all() as LedgerRow[];
      expect(rows).toHaveLength(1);
      const r = rows[0] as LedgerRow;
      expect(r.source_type).toBe("sync");
      expect(r.source_id).toBe("0123456789abcdef");
      expect(r.destination).toBe("trivy");
      expect(r.method).toBe("trivy.db.download");
      expect(r.timestamp).toBe(7);
      expect(r.hitl_status).toBe("not_required");
      expect(r.result_status).toBe("authorized");
      expect(r.row_hash).toBe(rowHash);
      expect(TRIVY_DB_EGRESS_SUMMARY).toBe(
        "trivy-db from mirror.gcr.io/aquasec, fallback ghcr.io/aquasecurity",
      );
      expect(JSON.parse(String(r.payload_summary))).toEqual({
        method: "trivy.db.download",
        summary: TRIVY_DB_EGRESS_SUMMARY,
      });
    } finally {
      db.close();
    }
  });

  test("throws when the append fails (the caller must not spawn)", () => {
    const db = new Database(":memory:");
    db.close();
    expect(() => recordTrivyDbEgress(db, { runId: "0123456789abcdef", now: 5 })).toThrow();
  });
});
