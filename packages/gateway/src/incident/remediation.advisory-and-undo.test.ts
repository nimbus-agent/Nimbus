import { describe, expect, test } from "bun:test";
import { ARGO_REPLY, type Harness, NOW, pick } from "../../test/helpers/remediation-harness.ts";
import { getProposal, getProposalByAction, setAdvisory } from "./proposal-store.ts";
import { createRemediation } from "./remediation.ts";
import { setupRemediationTests } from "./testing/remediation.test-helpers.ts";

const fixture = setupRemediationTests();
const { harness } = fixture;

describe("advisory mode refuses BEFORE anything (I57 (b))", () => {
  test("remediate: no record read, no derivation, no claim, no executor, no audit row, no prompt", async () => {
    const h = harness();
    const id = pick(h, "acknowledge");
    setAdvisory(fixture.db, true, NOW);
    const auditBefore = (
      fixture.db.query("SELECT count(*) AS n FROM audit_log").get() as { n: number }
    ).n;
    await expect(
      h.svc.remediate({ ref: "no-such-record", proposalId: "garbage", clientId: "a" }),
    ).rejects.toMatchObject({
      code: "ERR_ADVISORY_MODE",
    });
    await expect(
      h.svc.remediate({ ref: h.recordId, proposalId: id, clientId: "a" }),
    ).rejects.toMatchObject({
      code: "ERR_ADVISORY_MODE",
    });
    expect(h.makeCalls()).toBe(0);
    expect(h.prompts).toEqual([]);
    expect(h.dispatched).toEqual([]);
    expect((fixture.db.query("SELECT count(*) AS n FROM audit_log").get() as { n: number }).n).toBe(
      auditBefore,
    );
    expect(getProposal(fixture.db, id)?.status).toBe("proposed");
    // Proposals are still listed, and say so.
    expect(h.svc.proposals(h.recordId).advisory).toBe(true);
    expect(h.svc.advisory()).toBe(true);
  });

  test("undo is refused the same way, and advisory off restores both", async () => {
    const h = harness();
    const out = await h.svc.remediate({
      ref: h.recordId,
      proposalId: pick(h, "rollback_deploy"),
      clientId: "a",
    });
    expect(h.svc.setAdvisory(true)).toBe(true);
    const before = h.dispatched.length;
    await expect(h.svc.undo({ actionId: out.actionId, clientId: "a" })).rejects.toMatchObject({
      code: "ERR_ADVISORY_MODE",
    });
    expect(h.dispatched).toHaveLength(before);
    expect(h.svc.setAdvisory(false)).toBe(false);
    expect((await h.svc.undo({ actionId: out.actionId, clientId: "a" })).status).toBe("undone");
  });
});

describe("undo refusals carry the label", () => {
  test("an irreversible action names its reason; nothing is claimed or dispatched", async () => {
    const h = harness();
    const out = await h.svc.remediate({
      ref: h.recordId,
      proposalId: pick(h, "close"),
      clientId: "a",
    });
    expect(out.status).toBe("executed");
    expect(out.undoable).toBe(false);
    const before = h.dispatched.length;
    await expect(h.svc.undo({ actionId: out.actionId, clientId: "a" })).rejects.toMatchObject({
      code: "ERR_UNDO_REFUSED",
      message: "irreversible: a PagerDuty incident cannot be reopened through Nimbus",
    });
    expect(h.dispatched).toHaveLength(before);
    expect(getProposalByAction(fixture.db, out.actionId)?.undo_status).toBeNull();
  });

  test("not found, malformed, not executed, unknown class, no capture, nothing to undo", async () => {
    const h = harness();
    await expect(h.svc.undo({ actionId: "nope", clientId: "a" })).rejects.toMatchObject({
      code: "ERR_PROPOSAL_NOT_FOUND",
    });
    await expect(
      h.svc.undo({ actionId: "act_00000000000000ff", clientId: "a" }),
    ).rejects.toMatchObject({ code: "ERR_PROPOSAL_NOT_FOUND" });
    const id = pick(h, "rollback_deploy");
    fixture.db.run("UPDATE incident_proposal SET action_id = 'act_00000000000000aa' WHERE id = ?", [
      id,
    ]);
    await expect(
      h.svc.undo({ actionId: "act_00000000000000aa", clientId: "a" }),
    ).rejects.toMatchObject({
      code: "ERR_UNDO_REFUSED",
      message: "that action did not run (it is proposed)",
    });
    fixture.db.run(
      "UPDATE incident_proposal SET status = 'executed', tool_id = 'github_pr_comment_x' WHERE id = ?",
      [id],
    );
    await expect(
      h.svc.undo({ actionId: "act_00000000000000aa", clientId: "a" }),
    ).rejects.toMatchObject({
      message: "unknown: Nimbus does not know whether this can be undone",
    });
    fixture.db.run("UPDATE incident_proposal SET tool_id = 'argocd_app_rollback' WHERE id = ?", [
      id,
    ]);
    await expect(
      h.svc.undo({ actionId: "act_00000000000000aa", clientId: "a" }),
    ).rejects.toMatchObject({
      message: "no before-state was recorded for it, so the inverse cannot be built",
    });
    fixture.db.run("UPDATE incident_proposal SET captured_json = ? WHERE id = ?", [
      '{"currentHistoryId":"6"}',
      id,
    ]);
    await expect(
      h.svc.undo({ actionId: "act_00000000000000aa", clientId: "a" }),
    ).rejects.toMatchObject({
      message: "that call changed nothing, or cannot be reversed from what was recorded",
    });
    fixture.db.run("UPDATE incident_proposal SET undo_status = 'undoing' WHERE id = ?", [id]);
    await expect(
      h.svc.undo({ actionId: "act_00000000000000aa", clientId: "a" }),
    ).rejects.toMatchObject({ code: "ERR_PROPOSAL_BUSY" });
    expect(h.makeCalls()).toBe(0);
  });

  test("a denied undo is retryable; a failed one too", async () => {
    const h = harness();
    const out = await h.svc.remediate({
      ref: h.recordId,
      proposalId: pick(h, "rollback_deploy"),
      clientId: "a",
    });
    h.setAnswer({ approved: false });
    const denied = await h.svc.undo({ actionId: out.actionId, clientId: "a" });
    expect(denied.status).toBe("denied");
    expect(getProposalByAction(fixture.db, out.actionId)?.undo_status).toBeNull();
    const failing = createRemediation({
      db: fixture.db,
      makeExecutor: () => ({
        execute: async () => {
          throw new Error("down");
        },
      }),
      bindingsFor: () => undefined,
      dependsOn: () => new Map(),
      now: () => NOW,
    });
    expect(await failing.undo({ actionId: out.actionId, clientId: "a" })).toMatchObject({
      status: "failed",
      reason: "down",
    });
    expect(getProposalByAction(fixture.db, out.actionId)?.undo_status).toBeNull();
    h.setAnswer({ approved: true });
    expect((await h.svc.undo({ actionId: out.actionId, clientId: "a" })).status).toBe("undone");
  });

  test("an undo whose approval came from a script is declined and flagged", async () => {
    const h = harness();
    const out = await h.svc.remediate({
      ref: h.recordId,
      proposalId: pick(h, "rollback_deploy"),
      clientId: "a",
    });
    h.setAnswer({ approved: true, source: "script" });
    expect(await h.svc.undo({ actionId: out.actionId, clientId: "a" })).toMatchObject({
      status: "denied",
      nonHuman: true,
    });
  });
});

describe("undoable is judged per call, from the stored capture", () => {
  const rollbackView = (h: Harness, id: string) =>
    h.svc.proposals(h.recordId).proposals.find((p) => p.id === id);

  test("a rollback whose capture already shows the target id builds no inverse: not undoable on either path", async () => {
    // The application is already at history id 6, the id the rollback asks for.
    const history = ARGO_REPLY.status.history.slice(1);
    const h = harness({ argoReply: { ...ARGO_REPLY, status: { ...ARGO_REPLY.status, history } } });
    const id = pick(h, "rollback_deploy");
    const out = await h.svc.remediate({ ref: h.recordId, proposalId: id, clientId: "cli-1" });
    expect(out).toMatchObject({ status: "executed", undoable: false });
    expect(JSON.parse(getProposal(fixture.db, id)?.captured_json ?? "{}")["currentHistoryId"]).toBe(
      "6",
    );
    expect(rollbackView(h, id)).toMatchObject({ status: "executed", undoable: false });
  });

  test("an executed rollback read back through proposals() is undoable, and stays so with the older capture shape", async () => {
    const h = harness();
    const id = pick(h, "rollback_deploy");
    await h.svc.remediate({ ref: h.recordId, proposalId: id, clientId: "cli-1" });
    expect(rollbackView(h, id)).toMatchObject({ status: "executed", undoable: true });
    // A row recorded before the dry-run keys existed holds only what the inverse needs.
    fixture.db.run("UPDATE incident_proposal SET captured_json = ? WHERE id = ?", [
      JSON.stringify({ currentHistoryId: "7" }),
      id,
    ]);
    expect(rollbackView(h, id)).toMatchObject({ status: "executed", undoable: true });
    fixture.db.run("UPDATE incident_proposal SET captured_json = ? WHERE id = ?", [
      JSON.stringify({ currentHistoryId: "6" }),
      id,
    ]);
    expect(rollbackView(h, id)?.undoable).toBe(false);
  });
});
