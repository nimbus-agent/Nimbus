import { describe, expect, setSystemTime, test } from "bun:test";
import { appendAuditEntry } from "../db/audit-chain.ts";
import { appendBootMarker } from "../egress/egress-boot-marker.ts";
import { THIS_BINARY_COVERAGE } from "../egress/egress-coverage.ts";
import { appendEgressEntry, makeEgressSink } from "../egress/egress-ledger.ts";
import { pruneEgress } from "../egress/egress-prune.ts";
import { agentRequestContext } from "../engine/agent-request-context.ts";
import { NO_POLICY_OVERLAY, ToolExecutor } from "../engine/executor.ts";
import {
  codesOf,
  idOf,
  setupAgentDoorProofTests,
  T0,
  WRITE,
} from "./testing/agent-door-proof.test-helpers.ts";

const scene = setupAgentDoorProofTests();
const { executed, prove } = scene;

describe("proveByProposer - the egress prune", () => {
  async function pruned(before: number, ranAt: number): Promise<{ old: string; recent: string }> {
    const old = await executed(1, T0);
    // A boot after the cutoff, so a window that starts at the first surviving row is still covered.
    appendBootMarker(scene.db, THIS_BINARY_COVERAGE, T0 + 6_000);
    const recent = await executed(2, T0 + 10_000);
    setSystemTime(new Date(ranAt));
    pruneEgress(scene.db, before, ranAt);
    return { old, recent };
  }

  test("audit rows older than the prune's CUTOFF are not checked, counted; newer rows are checked", async () => {
    const { recent } = await pruned(T0 + 5_000, T0 + 20_000);
    const p = prove();
    expect(codesOf(p)).toEqual([]);
    expect(p.completeness.status).toBe("ok");
    expect(p.completeness.notChecked.prunedGateRows).toBeGreaterThan(0);
    expect(p.completeness.checkedCaptures).toBe(1);
    void recent;
  });

  test("a row NEWER than the cutoff but older than the tombstone's own timestamp IS checked", async () => {
    const { recent } = await pruned(T0 + 5_000, T0 + 20_000);
    // The recent capture's gate row (T0 + 10_020) is after the cutoff and before the tombstone.
    scene.db.run("DELETE FROM egress_ledger WHERE source_id = ?", [`agent:${recent}`]);
    expect(codesOf(prove())).toContain("audit_row_without_egress_row");
  });

  for (const summary of ["garbage", '{"before":"x"}']) {
    test(`a tombstone whose summary does not parse (${summary}) still exempts only what the hashed rows allow`, async () => {
      const { recent } = await pruned(T0 + 5_000, T0 + 20_000);
      scene.db.run("UPDATE egress_ledger SET payload_summary = ? WHERE source_type = 'prune'", [
        summary,
      ]);
      // The oldest surviving row (the boot marker, T0 + 6_000) bounds it: the old capture is
      // exempt, the recent one (gate row at T0 + 10_020) is checked.
      expect(prove().completeness.checkedCaptures).toBe(1);
      scene.db.run("DELETE FROM egress_ledger WHERE source_id = ?", [`agent:${recent}`]);
      expect(codesOf(prove())).toEqual(["audit_row_without_egress_row"]);
    });
  }

  test("raising the tombstone's unhashed summary to its own timestamp does not exempt a newer gate row", async () => {
    const { recent } = await pruned(T0 + 5_000, T0 + 20_000);
    scene.db.run("UPDATE egress_ledger SET payload_summary = ? WHERE source_type = 'prune'", [
      JSON.stringify({ before: T0 + 999_999_999, prunedCount: 1 }),
    ]);
    scene.db.run("DELETE FROM egress_ledger WHERE source_id = ?", [`agent:${recent}`]);
    const p = prove();
    // The oldest surviving non-tombstone row is T0 + 6_000, so the recent capture is still checked.
    expect(codesOf(p)).toContain("audit_row_without_egress_row");
    expect(p.completeness.checkedCaptures).toBe(1);
  });

  test("with no tombstone nothing is exempt", async () => {
    const id = await executed(1, T0);
    appendBootMarker(scene.db, THIS_BINARY_COVERAGE, T0 + 6_000);
    scene.db.run("DELETE FROM egress_ledger WHERE source_id = ?", [`agent:${id}`]);
    const p = prove();
    expect(codesOf(p)).toContain("audit_row_without_egress_row");
    expect(p.completeness.notChecked.prunedGateRows).toBe(0);
  });
});

describe("a request's own session id cannot write the reserved range", () => {
  test("an unrelated action run under sessionId agent:<real capture> is not in that capture's proof", async () => {
    const id = await executed(1, T0);
    const before = JSON.stringify(prove());
    setSystemTime(new Date(T0 + 500));
    const exec = new ToolExecutor(
      { requestApproval: async () => ({ approved: true, answerSource: "human" as const }) },
      { recordAudit: (e) => appendAuditEntry(scene.db, e) },
      { dispatch: async () => ({ ok: true }) },
      undefined,
      makeEgressSink(scene.db),
      NO_POLICY_OVERLAY,
      () => "team",
    );
    await agentRequestContext.run({ sessionId: `agent:${id}` }, () =>
      exec.execute({ type: WRITE, payload: { mcpToolId: "slack_message_post", input: {} } }),
    );
    const stored = scene.db
      .query<{ source_id: string | null }, []>(
        "SELECT source_id FROM egress_ledger WHERE source_type = 'task' ORDER BY id DESC LIMIT 1",
      )
      .get();
    expect(stored?.source_id).toBe(`session:agent:${id}`);
    const after = prove();
    expect(JSON.stringify(after)).toBe(before);
    expect(after.completeness.status).toBe("ok");
    expect(after.groups[0]?.dispatches).toBe(1);
  });

  test("a stray malformed row in the reserved range is reported, and never makes another capture indeterminate", async () => {
    await executed(1, T0);
    for (const forged of ["agent:x", "agent:", `agent:${idOf(1)}|x`, `agent:${idOf(1)}x`]) {
      appendEgressEntry(scene.db, {
        timestamp: T0 + 600,
        sourceType: "task",
        sourceId: forged,
        destination: "slack",
        method: WRITE,
        payloadSummary: "{}",
        hitlStatus: "approved",
        resultStatus: "authorized",
      });
    }
    const p = prove();
    expect(p.completeness.status).toBe("ok");
    expect(p.completeness.mismatches).toEqual([]);
    expect(p.completeness.foreignRows).toBe(4);
    expect(p.completeness.causes).toEqual([]);
    expect(p.groups[0]?.dispatches).toBe(1);
  });

  test("a well-formed stray row names its capture and is a mismatch for that capture only", async () => {
    const id = await executed(1, T0);
    await executed(2, T0 + 100);
    appendEgressEntry(scene.db, {
      timestamp: T0 + 600,
      sourceType: "task",
      sourceId: `agent:${id}`,
      destination: "slack",
      method: "slack.other.thing",
      payloadSummary: "{}",
      hitlStatus: "approved",
      resultStatus: "authorized",
    });
    const p = prove();
    expect(p.completeness.mismatches.length).toBeGreaterThan(0);
    expect(p.completeness.mismatches.every((m) => m.captureId === id)).toBe(true);
    expect(codesOf(p)).toContain("egress_row_without_audit_row");
  });
});
