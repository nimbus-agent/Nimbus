import { describe, expect, test } from "bun:test";
import { appendAuditEntry } from "../db/audit-chain.ts";
import { appendBootMarker } from "../egress/egress-boot-marker.ts";
import { THIS_BINARY_COVERAGE } from "../egress/egress-coverage.ts";
import { appendEgressEntry } from "../egress/egress-ledger.ts";
import { MISMATCH_CODES } from "./agent-door-proof.ts";
import {
  codesOf,
  idOf,
  setupAgentDoorProofTests,
  T0,
  WRITE,
} from "./testing/agent-door-proof.test-helpers.ts";

const scene = setupAgentDoorProofTests();
const { submit, accept, outcome, dispatch, executed, prove } = scene;

describe("proveByProposer - the completeness check", () => {
  async function healthy(): Promise<string> {
    return executed(1, T0, { withBefore: true });
  }

  test("a deleted egress row of the write is a mismatch (audit_row_without_egress_row)", async () => {
    const id = await healthy();
    scene.db.run("DELETE FROM egress_ledger WHERE source_id = ? AND method = ?", [
      `agent:${id}`,
      "jira.comment.add",
    ]);
    const p = prove();
    expect(codesOf(p)).toContain("audit_row_without_egress_row");
    expect(p.completeness.status).toBe("indeterminate");
    expect(p.completeness.causes).toContain("mismatch");
  });

  test("a deleted audit row is a mismatch (egress_row_without_audit_row)", async () => {
    const id = await healthy();
    scene.db.run(
      "DELETE FROM audit_log WHERE action_type = 'jira.comment.add' AND action_json LIKE ?",
      [`%${id}%`],
    );
    expect(codesOf(prove())).toContain("egress_row_without_audit_row");
  });

  test("a flipped status is a mismatch (status_differs)", async () => {
    const id = await healthy();
    scene.db.run(
      "UPDATE egress_ledger SET hitl_status = 'rejected', result_status = 'blocked' WHERE source_id = ? AND method = ?",
      [`agent:${id}`, "jira.comment.add"],
    );
    expect(codesOf(prove())).toContain("status_differs");
  });

  test("a blocked row beside an approval is a mismatch (result_status_differs)", async () => {
    const id = await healthy();
    scene.db.run(
      "UPDATE egress_ledger SET result_status = 'blocked' WHERE source_id = ? AND method = ?",
      [`agent:${id}`, "jira.comment.add"],
    );
    expect(codesOf(prove())).toContain("result_status_differs");
  });

  test("a duplicated dispatch is a mismatch (duplicate_dispatch)", async () => {
    const id = await healthy();
    appendEgressEntry(scene.db, {
      timestamp: T0 + 25,
      sourceType: "task",
      sourceId: `agent:${id}`,
      destination: "jira",
      method: "jira.comment.add",
      payloadSummary: "{}",
      hitlStatus: "approved",
      resultStatus: "authorized",
    });
    expect(codesOf(prove())).toContain("duplicate_dispatch");
  });

  test("an accepted proposal with no outcome, older than the newest boot marker, is a mismatch (missing_outcome)", async () => {
    const id = idOf(1);
    submit(id, T0);
    accept(id, T0 + 10);
    await dispatch(id, T0 + 20);
    appendBootMarker(scene.db, THIS_BINARY_COVERAGE, T0 + 5_000);
    expect(codesOf(prove())).toContain("missing_outcome");
  });

  test("the same proposal with no outcome yet, accepted after the newest boot marker, is merely in flight", async () => {
    const id = idOf(1);
    submit(id, T0);
    accept(id, T0 + 10);
    await dispatch(id, T0 + 20);
    const p = prove();
    expect(codesOf(p)).toEqual([]);
    expect(p.completeness.status).toBe("ok");
  });

  test("a changed label is a mismatch (label_changed)", async () => {
    const id = await healthy();
    scene.db.run(
      'UPDATE audit_log SET action_json = replace(action_json, \'"label":"claude-desktop"\', \'"label":"someone-else"\') WHERE action_type = \'jira.comment.add\'',
    );
    expect(codesOf(prove())).toContain("label_changed");
    void id;
  });

  test("a credential-shaped label is compared after the same redaction, so it is not a false mismatch", async () => {
    const label = `sk-${"a".repeat(30)}`;
    await executed(1, T0, { label });
    const p = prove();
    expect(codesOf(p)).toEqual([]);
    expect(p.completeness.status).toBe("ok");
  });

  test("executed without an approved gate row, and rejected beside one, are mismatches", async () => {
    // executed, but the owner's gate said no.
    const a = idOf(1);
    submit(a, T0);
    accept(a, T0 + 10);
    await dispatch(a, T0 + 20, { approve: false });
    outcome(a, T0 + 30, "executed");
    // rejected, but the gate approved.
    const b = idOf(2);
    submit(b, T0 + 100);
    accept(b, T0 + 110);
    await dispatch(b, T0 + 120);
    outcome(b, T0 + 130, "rejected");
    const codes = codesOf(prove());
    expect(codes).toContain("executed_without_approval");
    expect(codes).toContain("rejected_with_approval");
  });

  test("a second accept or a second outcome is a mismatch", async () => {
    const id = await executed(1, T0);
    accept(id, T0 + 40);
    outcome(id, T0 + 50, "executed");
    const codes = codesOf(prove());
    expect(codes).toContain("duplicate_accept");
    expect(codes).toContain("duplicate_outcome");
  });

  test("an egress agent row with no audit gate row at all is a mismatch, even with no accept row", () => {
    appendEgressEntry(scene.db, {
      timestamp: T0,
      sourceType: "task",
      sourceId: `agent:${idOf(7)}`,
      destination: "slack",
      method: WRITE,
      payloadSummary: "{}",
      hitlStatus: "approved",
      resultStatus: "authorized",
    });
    expect(codesOf(prove())).toContain("egress_row_without_audit_row");
  });

  test("a gate row with no accept row is a mismatch (accept_missing)", async () => {
    submit(idOf(1), T0);
    await dispatch(idOf(1), T0 + 20);
    expect(codesOf(prove())).toContain("accept_missing");
  });

  test("the twelve codes are the whole vocabulary", () => {
    expect(MISMATCH_CODES).toHaveLength(12);
    expect(new Set<string>(MISMATCH_CODES)).toEqual(
      new Set<string>([
        "accept_missing",
        "audit_row_without_egress_row",
        "duplicate_accept",
        "duplicate_dispatch",
        "duplicate_outcome",
        "egress_row_without_audit_row",
        "executed_without_approval",
        "label_changed",
        "missing_outcome",
        "rejected_with_approval",
        "result_status_differs",
        "status_differs",
      ]),
    );
  });

  test("an accept just BEFORE the window with its dispatch inside it, egress row deleted, is a mismatch", async () => {
    const id = idOf(1);
    submit(id, T0);
    accept(id, T0 + 10);
    await dispatch(id, T0 + 100);
    outcome(id, T0 + 110, "executed");
    scene.db.run("DELETE FROM egress_ledger WHERE source_id = ?", [`agent:${id}`]);
    const p = prove({ sinceMs: T0 + 50 });
    expect(codesOf(p)).toContain("audit_row_without_egress_row");
  });

  test("a proposal accepted before this version is not checked, counted, and never a mismatch", async () => {
    const id = idOf(1);
    submit(id, T0);
    accept(id, T0 + 10, { preVersion: true });
    await dispatch(id, T0 + 20);
    outcome(id, T0 + 30, "executed");
    scene.db.run("DELETE FROM egress_ledger WHERE source_id = ?", [`agent:${id}`]);
    const p = prove();
    expect(p.completeness.status).toBe("ok");
    expect(p.completeness.notChecked.preVersionCaptures).toBe(1);
    expect(p.completeness.checkedCaptures).toBe(0);
  });
});

describe("proveByProposer - causes of indeterminate", () => {
  test("a failed audit chain, a failed egress chain and no boot marker each make it indeterminate with their own cause", async () => {
    await executed(1, T0);
    expect(prove({ audit: { ok: false, reason: "x" } }).completeness.causes).toEqual([
      "audit_chain_broken",
    ]);
    expect(prove({ egress: { ok: false, reason: "y" } }).completeness.causes).toEqual([
      "egress_chain_broken",
    ]);
    scene.db.run("DELETE FROM egress_ledger WHERE source_type = 'boot'");
    const p = prove();
    expect(p.completeness.status).toBe("indeterminate");
    expect(p.completeness.causes).toEqual(["coverage_none"]);
  });

  test("a scan over the row cap is cut and indeterminate", async () => {
    await executed(1, T0);
    await executed(2, T0 + 100);
    const p = prove({ maxRows: 3 });
    expect(p.scanCut).toBe(true);
    expect(p.completeness.status).toBe("indeterminate");
    expect(p.completeness.causes).toContain("scan_cut");
  });

  test("an unreadable lifecycle row is indeterminate; a cut outcome row is still read", async () => {
    const id = await executed(1, T0);
    appendAuditEntry(scene.db, {
      actionType: "capture.action.accept",
      hitlStatus: "not_required",
      actionJson: `{"captureId":"${idOf(5)}",oops`,
      timestamp: T0 + 40,
    });
    const p = prove();
    expect(p.completeness.causes).toContain("unreadable_row");
    expect(p.completeness.unreadableRows).toBe(1);
    void id;
  });

  test("a cut outcome row (the audit cap) still counts as its outcome", async () => {
    const id = idOf(1);
    submit(id, T0);
    accept(id, T0 + 10);
    await dispatch(id, T0 + 20);
    appendAuditEntry(scene.db, {
      actionType: "capture.action.outcome",
      hitlStatus: "not_required",
      actionJson: `{"captureId":"${id}","actionType":"${WRITE}","outcome":"executed","outcomeRef":"https://x/${"p".repeat(4100)}…[truncated]`,
      timestamp: T0 + 30,
    });
    const p = prove();
    expect(p.completeness.unreadableRows).toBe(0);
    expect(p.groups[0]?.executed).toBe(1);
    expect(p.completeness.status).toBe("ok");
  });
});
