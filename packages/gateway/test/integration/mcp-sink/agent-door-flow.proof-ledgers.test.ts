import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { verifyAuditChain } from "../../../src/db/audit-verify.ts";
import { appendBootMarker } from "../../../src/egress/egress-boot-marker.ts";
import { THIS_BINARY_COVERAGE } from "../../../src/egress/egress-coverage.ts";
import { verifyEgressChain } from "../../../src/egress/egress-verify.ts";
import { LocalIndex } from "../../../src/index/local-index.ts";
import {
  AGENT,
  code,
  HEAD,
  OWNER,
  OWNER_UI,
  setupAgentDoorFlowTests,
  UNDECLARED,
} from "./agent-door-flow.test-helpers.ts";

const fixture = setupAgentDoorFlowTests();
const { rpc, submit, approve, approveForAgents } = fixture;

const decline = (id: string) => rpc(OWNER, "approvals.decline", { id });

describe("AD4 (acceptance A5): the proof names the door and the proposer in both ledgers", () => {
  const MERGE = { owner: "o", repo: "r", pullNumber: 1, sha: HEAD };

  interface Group {
    readonly label: string | null;
    readonly proposed: number;
    readonly approved: number;
    readonly declined: number;
    readonly executed: number;
    readonly dispatches: number;
    readonly connections: number;
  }
  interface Proof {
    readonly labelsVerified: boolean;
    readonly groups: Group[];
    readonly completeness: {
      readonly status: string;
      readonly causes: string[];
      readonly mismatches: { code: string; captureId: string }[];
      readonly checkedCaptures: number;
    };
  }
  const prove = (client = OWNER, params: unknown = {}) =>
    rpc(client, "audit.proveByProposer", params) as Promise<Proof>;

  beforeEach(() => {
    fixture.proofIndex = new LocalIndex(fixture.db);
    appendBootMarker(fixture.db, THIS_BINARY_COVERAGE, 1);
    approveForAgents("github", 4, ["github_pr_merge"]);
  });
  afterEach(() => {
    fixture.proofIndex = undefined;
  });

  test("a proposed, approved and executed write leaves one approved audit row and one authorized egress row naming the door and the proposer; both chains verify and the report is ok", async () => {
    const { id } = await submit("github.pr.merge", MERGE);
    expect((await approve(id)).state).toBe("executed");

    const gate = fixture.db
      .query(
        "SELECT hitl_status, action_json FROM audit_log WHERE action_type = 'github.pr.merge' AND hitl_status = 'approved'",
      )
      .all() as { hitl_status: string; action_json: string }[];
    expect(gate).toHaveLength(1);
    const row = JSON.parse(gate[0]?.action_json ?? "{}") as {
      action: { proposer: { door: string; captureId: string; label: string; labelSource: string } };
    };
    expect(row.action.proposer).toEqual({
      door: "agent",
      captureId: id,
      label: "claude-code",
      labelSource: "declared",
    });

    type EgressRow = { source_id: string; payload_summary: string; result_status: string };
    const egress = fixture.db
      .query(
        "SELECT source_id, payload_summary, result_status FROM egress_ledger WHERE method = 'github.pr.merge' AND source_id = ?",
      )
      .all(`agent:${id}`) as EgressRow[];
    expect(egress).toHaveLength(1);
    expect(egress[0]?.result_status).toBe("authorized");
    expect(egress[0]?.payload_summary.startsWith('{"agent":{"label":"claude-code"')).toBe(true);

    // The before-state read ran for this proposal and is attributed to it in both ledgers.
    const attributed = fixture.db
      .query("SELECT COUNT(*) AS n FROM egress_ledger WHERE source_id = ?")
      .get(`agent:${id}`) as { n: number };
    expect(attributed.n).toBeGreaterThan(1);

    expect(verifyAuditChain(fixture.proofIndex as LocalIndex, { fromId: 0 }).ok).toBe(true);
    expect(verifyEgressChain(fixture.db).ok).toBe(true);

    const proof = await prove();
    expect(proof.labelsVerified).toBe(false);
    expect(proof.completeness.status).toBe("ok");
    expect(proof.completeness.mismatches).toEqual([]);
    expect(proof.groups).toHaveLength(1);
    expect(proof.groups[0]).toMatchObject({
      label: "claude-code",
      proposed: 1,
      approved: 1,
      declined: 0,
      executed: 1,
      connections: 1,
    });
    expect(proof.groups[0]?.dispatches).toBeGreaterThanOrEqual(1);
  });

  test("a declined proposal in the same history keeps the report ok and is counted as declined", async () => {
    const first = await submit("github.pr.merge", MERGE);
    expect((await approve(first.id)).state).toBe("executed");
    const second = await submit("github.pr.merge", { ...MERGE, pullNumber: 2 });
    await decline(second.id);
    const proof = await prove();
    expect(proof.completeness.status).toBe("ok");
    expect(proof.groups[0]).toMatchObject({ proposed: 2, approved: 1, declined: 1, executed: 1 });
  });

  test("a proposal the owner rejects at the prompt is ledgered blocked and the report stays ok", async () => {
    fixture.answer = () => ({ approved: false, answerSource: "human" });
    const { id } = await submit("github.pr.merge", MERGE);
    expect((await approve(id)).state).not.toBe("executed");
    const proof = await prove();
    expect(proof.completeness.status).toBe("ok");
    expect(proof.groups[0]?.executed).toBe(0);
  });

  test("deleting the egress row of the dispatch makes the report indeterminate, naming the mismatch and the capture", async () => {
    const { id } = await submit("github.pr.merge", MERGE);
    expect((await approve(id)).state).toBe("executed");
    expect((await prove()).completeness.status).toBe("ok");

    fixture.db.run("DELETE FROM egress_ledger WHERE method = 'github.pr.merge' AND source_id = ?", [
      `agent:${id}`,
    ]);
    const proof = await prove();
    expect(proof.completeness.status).toBe("indeterminate");
    expect(proof.completeness.causes).toContain("mismatch");
    expect(proof.completeness.mismatches).toContainEqual({
      code: "audit_row_without_egress_row",
      captureId: id,
    });
  });

  test("audit.listByDoor shows the agent door row with the unverified label, and a proposer filter narrows it", async () => {
    const { id } = await submit("github.pr.merge", MERGE);
    await approve(id);
    const listed = (await rpc(OWNER, "audit.listByDoor", { door: "agent" })) as {
      rows: { actionType: string; captureId?: string; label?: string | null; subStep: boolean }[];
    };
    const gateRow = listed.rows.find((r) => r.actionType === "github.pr.merge" && !r.subStep);
    expect(gateRow?.captureId).toBe(id);
    expect(gateRow?.label).toBe("claude-code");
    const other = (await rpc(OWNER_UI, "audit.listByDoor", {
      door: "agent",
      proposer: "someone-else",
    })) as { rows: unknown[] };
    expect(other.rows).toEqual([]);
  });

  test("an mcp connection (and an undeclared one) is refused both methods", async () => {
    for (const client of [AGENT, UNDECLARED]) {
      expect(await code(rpc(client, "audit.proveByProposer", {}))).toContain("cli, ui or editor");
      expect(await code(rpc(client, "audit.listByDoor", { door: "agent" }))).toContain(
        "declared cli, ui or editor",
      );
    }
    expect((await prove(OWNER_UI)).labelsVerified).toBe(false);
  });
});
