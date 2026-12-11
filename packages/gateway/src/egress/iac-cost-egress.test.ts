import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { IAC_COST_EGRESS_SUMMARY, recordIacCostEgress } from "./iac-cost-egress.ts";

type LedgerRow = {
  source_type: string;
  source_id: string | null;
  destination: string;
  method: string;
  hitl_status: string;
  result_status: string;
  row_hash: string;
  payload_summary: string;
};

describe("recordIacCostEgress (Phase 8 S5c)", () => {
  test("appends one iac_cost row with the fixed destination, method and summary", () => {
    const db = new Database(":memory:");
    try {
      runIndexedSchemaMigrations(db, 71);
      const { rowHash } = recordIacCostEgress(db, { runId: "0123456789abcdef", now: 5 });
      const rows = db.query("SELECT * FROM egress_ledger").all() as LedgerRow[];
      expect(rows).toHaveLength(1);
      const r = rows[0] as LedgerRow;
      expect(r.source_type).toBe("iac_cost");
      expect(r.source_id).toBe("0123456789abcdef");
      expect(r.destination).toBe("pricing.api.infracost.io");
      expect(r.method).toBe("infracost.breakdown");
      expect(r.hitl_status).toBe("not_required");
      expect(r.result_status).toBe("authorized");
      expect(r.row_hash).toBe(rowHash);
      expect(JSON.parse(String(r.payload_summary))).toEqual({
        method: "infracost.breakdown",
        summary: IAC_COST_EGRESS_SUMMARY,
      });
    } finally {
      db.close();
    }
  });

  test("throws when the append fails (the caller must not spawn)", () => {
    const db = new Database(":memory:");
    db.close();
    expect(() => recordIacCostEgress(db, { runId: "0123456789abcdef", now: 5 })).toThrow();
  });
});
