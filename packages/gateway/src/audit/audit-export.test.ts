import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { LocalIndex } from "../index/local-index.ts";
import { dispatchAuditRpc } from "../ipc/audit-rpc.ts";
import { auditExportPage, wholeAuditLog } from "./audit-export.ts";

let db: Database;
let index: LocalIndex;

beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  index = new LocalIndex(db);
});
afterEach(() => db.close());

/** Rows straight into the table: the chain does not matter here, and 10,001 hashed ones take long. */
function fill(rows: number, json = "{}"): void {
  db.transaction(() => {
    const add = db.query(
      "INSERT INTO audit_log (action_type, hitl_status, action_json, timestamp, row_hash, prev_hash) VALUES ('x.y', 'approved', ?, 1, 'a', 'b')",
    );
    for (let i = 0; i < rows; i += 1) add.run(json);
  })();
}

test("a log longer than 10,000 rows is exported whole, in order", () => {
  fill(10_001);
  const ids = wholeAuditLog(index).map((r) => r.id);
  expect(ids).toHaveLength(10_001);
  expect(ids).toEqual(ids.toSorted((a, b) => a - b));
  expect(new Set(ids).size).toBe(10_001);
});

test("a page of long rows stays far under the 1 MiB frame, also when quotes are escaped", () => {
  fill(200, JSON.stringify({ text: 'é"'.repeat(3_000) }));
  let after: number | null = 0;
  let rows = 0;
  let pages = 0;
  while (after !== null) {
    const page = auditExportPage(index, after);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(600 * 1024);
    rows += page.rows.length;
    pages += 1;
    after = page.nextAfterId;
  }
  expect(rows).toBe(200);
  expect(pages).toBeGreaterThan(2);
});

test("a row larger than a page comes alone instead of never", () => {
  fill(2, JSON.stringify({ text: "x".repeat(600 * 1024) }));
  const first = auditExportPage(index, 0);
  expect(first.rows).toHaveLength(1);
  expect(auditExportPage(index, first.nextAfterId ?? -1)).toMatchObject({ nextAfterId: null });
});

test("an empty log is one empty page, and exactly 1,000 rows end with one", () => {
  expect(auditExportPage(index, 0)).toEqual({ rows: [], nextAfterId: null });
  fill(1_000);
  expect(wholeAuditLog(index)).toHaveLength(1_000);
});

test("over IPC: pages with afterId; without it a longer log is refused, not cut", async () => {
  fill(3);
  const ask = (params: unknown) =>
    dispatchAuditRpc("audit.exportAll", params, { index, callerKind: "cli" });
  expect(await ask({ afterId: 1 })).toMatchObject({
    value: { rows: [{ id: 2 }, { id: 3 }], nextAfterId: null },
  });
  await expect(ask({ afterId: -1 })).rejects.toThrow("afterId must be a non-negative integer");
  expect(await ask({})).toMatchObject({ value: [{ id: 1 }, { id: 2 }, { id: 3 }] });
  fill(9_998);
  await expect(ask({})).rejects.toThrow("the log has 10001 rows");
});
