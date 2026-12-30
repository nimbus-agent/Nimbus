import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { LocalIndex } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { dispatchAuditRpc } from "../ipc/audit-rpc.ts";
import { appendAuditEntry } from "./audit-chain.ts";
import { VERIFY_PAGE_ROWS, verifyAuditChain } from "./audit-verify.ts";

/** A log in which the rows `gaps` are what `db repair` of 12.27.0 and earlier wrote: no hashes. */
function logWith(rows: number, gaps: readonly number[], schema?: number): LocalIndex {
  const db = new Database(":memory:");
  if (schema === undefined) LocalIndex.ensureSchema(db);
  else runIndexedSchemaMigrations(db, schema);
  db.transaction(() => {
    for (let id = 1; id <= rows; id += 1) {
      if (gaps.includes(id)) {
        db.run(
          "INSERT INTO audit_log (action_type, hitl_status, action_json, timestamp) VALUES ('db.repair', 'not_required', '{}', ?)",
          [id],
        );
      } else {
        appendAuditEntry(db, {
          actionType: "a",
          hitlStatus: "approved",
          actionJson: "{}",
          timestamp: id,
        });
      }
    }
  })();
  return new LocalIndex(db);
}

const verify = (idx: LocalIndex) => verifyAuditChain(idx, { fromId: 0 });

describe("verifyAuditChain: entries an old db repair wrote without hashes", () => {
  const cases: ReadonlyArray<readonly [string, number, readonly number[]]> = [
    ["one", 6, [3]],
    ["several", 9, [3, 7]],
    ["two in a row", 6, [3, 4]],
    ["the first row", 4, [1]],
    ["the last row", 4, [4]],
    ["the last row of a page", VERIFY_PAGE_ROWS + 5, [VERIFY_PAGE_ROWS]],
    ["the first row of the next page", VERIFY_PAGE_ROWS + 5, [VERIFY_PAGE_ROWS + 1]],
  ];
  for (const [name, rows, gaps] of cases) {
    test(`${name}: the check fails, names it and goes on`, () => {
      const got = verify(logWith(rows, gaps));
      expect(got).toMatchObject({ ok: false, gaps: [...gaps], verifiedRows: rows - gaps.length });
      expect(got.firstBreakAtId).toBeUndefined();
      expect(got.reason).toContain("written by db repair without a checksum");
    });
  }

  test("a log from before the federation column", () => {
    expect(verify(logWith(5, [2], 32))).toMatchObject({ ok: false, gaps: [2], verifiedRows: 4 });
  });

  test("a changed entry behind the gap is found, and its reason is the one given", () => {
    const idx = logWith(8, [3]);
    idx.rawDb.run("UPDATE audit_log SET action_json = '{\"t\":1}' WHERE id = 6");
    expect(verify(idx)).toEqual({
      ok: false,
      verifiedRows: 4,
      lastVerifiedId: 5,
      gaps: [3],
      firstBreakAtId: 6,
      reason: "row_hash mismatch at id 6",
    });
  });

  test("an entry removed just behind the gap is found", () => {
    const idx = logWith(8, [3]);
    idx.rawDb.run("DELETE FROM audit_log WHERE id = 4");
    expect(verify(idx)).toMatchObject({ gaps: [3], firstBreakAtId: 5 });
  });

  for (const [name, change] of [
    ["one hash missing", "UPDATE audit_log SET prev_hash = NULL WHERE id = 3"],
    ["the other hash missing", "UPDATE audit_log SET row_hash = NULL WHERE id = 3"],
    ["empty hashes", "UPDATE audit_log SET row_hash = '', prev_hash = '' WHERE id = 3"],
    ["another type", "UPDATE audit_log SET row_hash = NULL, prev_hash = NULL WHERE id = 3"],
  ] as const) {
    test(`${name} is a plain break`, () => {
      const idx = logWith(5, []);
      if (name !== "another type") {
        idx.rawDb.run("UPDATE audit_log SET action_type = 'db.repair' WHERE id = 3");
      }
      idx.rawDb.run(change);
      const got = verify(idx);
      expect(got).toMatchObject({ ok: false, firstBreakAtId: 3, verifiedRows: 2 });
      expect(got.gaps).toBeUndefined();
    });
  }

  test("a range that begins at the gap, before it and behind it", () => {
    const idx = logWith(8, [3]);
    expect(verifyAuditChain(idx, { fromId: 3, toId: 8 })).toMatchObject({ ok: true });
    expect(verifyAuditChain(idx, { fromId: 2, toId: 5 })).toMatchObject({ ok: false, gaps: [3] });
    expect(verifyAuditChain(idx, { fromId: 5, toId: 8 })).toMatchObject({ ok: true });
  });

  test("the check without `full` reports it each time", async () => {
    const idx = logWith(6, [3]);
    for (let i = 0; i < 2; i += 1) {
      const hit = await dispatchAuditRpc("audit.verify", {}, { index: idx });
      expect(hit).toMatchObject({ value: { ok: false, gaps: [3] } });
    }
    expect(idx.getAuditVerifiedThroughId()).toBe(0);
  });

  test("the proof by proposer names it, but not when there is a real break as well", async () => {
    const idx = logWith(6, [3]);
    const prove = () =>
      dispatchAuditRpc("audit.proveByProposer", {}, { index: idx, callerKind: "cli" });
    const causes = expect.arrayContaining(["audit_chain_broken"]);
    expect(await prove()).toMatchObject({ value: { completeness: { causes, auditGaps: [3] } } });
    idx.rawDb.run("UPDATE audit_log SET timestamp = 99 WHERE id = 5");
    const both = (await prove()) as { value: { completeness: Record<string, unknown> } };
    expect(both.value.completeness).toMatchObject({ causes });
    expect(both.value.completeness).not.toHaveProperty("auditGaps");
  });
});
