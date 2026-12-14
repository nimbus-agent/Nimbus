import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { recordClipFetchEgress } from "./clip-fetch-egress.ts";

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

describe("recordClipFetchEgress", () => {
  test("appends one clip_fetch row naming the label, host, method and hop", () => {
    const db = new Database(":memory:");
    try {
      runIndexedSchemaMigrations(db, 71);
      const { rowHash } = recordClipFetchEgress(db, {
        label: "laptop",
        destination: "wiki.corp.example:8443",
        hop: 2,
        listed: true,
        status: "blocked",
        now: 7,
      });
      const rows = db.query("SELECT * FROM egress_ledger").all() as LedgerRow[];
      expect(rows).toHaveLength(1);
      const r = rows[0] as LedgerRow;
      expect(r.source_type).toBe("clip_fetch");
      expect(r.source_id).toBe("laptop");
      expect(r.destination).toBe("wiki.corp.example:8443");
      expect(r.method).toBe("clip.pdf.fetch");
      expect(r.hitl_status).toBe("not_required");
      expect(r.result_status).toBe("blocked");
      expect(r.row_hash).toBe(rowHash);
      expect(JSON.parse(String(r.payload_summary))).toEqual({
        method: "clip.pdf.fetch",
        summary: "hop 2 listed",
      });
    } finally {
      db.close();
    }
  });

  test("labels an unlisted host as public", () => {
    const db = new Database(":memory:");
    try {
      runIndexedSchemaMigrations(db, 71);
      recordClipFetchEgress(db, {
        label: "laptop",
        destination: "example.com",
        hop: 0,
        listed: false,
        status: "authorized",
        now: 8,
      });
      const r = db.query("SELECT * FROM egress_ledger").get() as LedgerRow;
      expect(r.result_status).toBe("authorized");
      expect(JSON.parse(String(r.payload_summary)).summary).toBe("hop 0 public");
    } finally {
      db.close();
    }
  });

  test("throws when the append fails (the caller must not fetch)", () => {
    const db = new Database(":memory:");
    db.close();
    expect(() =>
      recordClipFetchEgress(db, {
        label: "laptop",
        destination: "example.com",
        hop: 0,
        listed: false,
        status: "authorized",
        now: 7,
      }),
    ).toThrow();
  });
});
