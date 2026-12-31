// Phase 10 IC5a: the remediation service over the REAL ToolExecutor (`buildRemediationExecutor`), real SQLite
// and a fake dispatcher. The owner approves through the real gate; the audit rows carry the incident link;
// `audit replay` reads them back. Advisory mode refuses before any claim, read or prompt.
import { describe, expect, test } from "bun:test";
import { NOW, OPENED, pick } from "../../test/helpers/remediation-harness.ts";
import { chainVerifiers, replayIncident } from "../audit/incident-replay.ts";
import { buildRecord } from "./__fixtures__/record-builder.ts";
import { upsertIncidentRecord } from "./incident-store.ts";
import { getProposal, getProposalByAction } from "./proposal-store.ts";
import { createRemediation, RemediationError } from "./remediation.ts";
import { setupRemediationTests } from "./testing/remediation.test-helpers.ts";

function must<T>(x: T | undefined): T {
  if (x === undefined) throw new Error("expected a value");
  return x;
}

const fixture = setupRemediationTests();
const { harness } = fixture;

describe("the bad-deploy rollback, end to end through the real gate", () => {
  test("lists the rollback with its label and the fixed dry-run line", () => {
    const h = harness();
    const view = h.svc.proposals(h.recordId);
    const rb = view.proposals.find((p) => p.kind === "rollback_deploy");
    expect(rb).toMatchObject({
      toolId: "argocd_app_rollback",
      input: { name: "pay-app", id: 6 },
      reversibility: "reversible",
      status: "proposed",
      confidence: null,
      undoable: false,
    });
    expect(rb?.evidence?.dryRun).toBe(
      "--dry-run reads the target's current state and, where its reader captures it, predicts the outcome; nothing is run",
    );
    expect(view.advisory).toBe(false);
    expect(view.proposals.map((p) => p.kind)).toEqual(["rollback_deploy", "acknowledge", "close"]);
  });

  test("a proposal that an older version stored with a number is listed without it", async () => {
    const h = harness();
    const id = pick(h, "rollback_deploy");
    await h.svc.remediate({ ref: h.recordId, proposalId: id, clientId: "cli-1" });
    const terms = { terms: [{ name: "recency", weight: 80, met: true }], total: 80 };
    fixture.db.run(
      "UPDATE incident_proposal SET confidence = 80, evidence_json = json_set(evidence_json, '$.confidence', json(?)) WHERE id = ?",
      [JSON.stringify(terms), id],
    );
    const stored = h.svc.proposals(h.recordId).proposals.find((p) => p.id === id);
    expect(stored).toMatchObject({ status: "executed", confidence: null });
    expect(stored?.evidence?.confidence).toBeNull();
  });

  test("approving runs the before-state read, shows the proposer and label, types the confirm text and dispatches once", async () => {
    const h = harness();
    const id = pick(h, "rollback_deploy");
    const out = await h.svc.remediate({ ref: h.recordId, proposalId: id, clientId: "cli-1" });
    expect(out).toMatchObject({
      proposalId: id,
      status: "executed",
      nonHuman: false,
      undoable: true,
    });
    expect(h.confirms).toEqual(["argocd/rollback pay-app@6"]);
    const prompt = h.prompts[0] ?? "";
    expect(prompt).toContain("Proposed by: the incident engine");
    expect(prompt).toContain("Reversibility: reversible - nimbus incident undo can reverse it");
    expect(h.dispatched.map((a) => a.type)).toEqual(["argocd.before.read", "argocd.app.rollback"]);
    expect(h.dispatched[1]?.payload).toMatchObject({ input: { name: "pay-app", id: 6 } });
    const stored = getProposal(fixture.db, id);
    expect(stored?.status).toBe("executed");
    expect(JSON.parse(stored?.captured_json ?? "")).toEqual({
      currentHistoryId: "7",
      autoSync: "off",
      historyIds: "7,6,5",
    });
    expect(stored?.action_id).toBe(out.actionId);
    // The write carries no origin and no caller-chosen tool: built from the stored row.
    const writeRow = fixture.db
      .query("SELECT action_json FROM audit_log WHERE action_type = 'argocd.app.rollback'")
      .get() as { action_json: string };
    expect(writeRow.action_json.startsWith(`{"incident":{"id":"${h.recordId}","version":1}`)).toBe(
      true,
    );
    expect(writeRow.action_json).toContain(
      `"engineProposal":{"proposalId":"${id}","reversibility":"reversible","blast":{`,
    );
    expect(writeRow.action_json).not.toContain('"origin"');
    expect(h.egress.length).toBeGreaterThanOrEqual(2);
  });

  test("undo builds the inverse from the recorded before-state, asks again, rolls back to the current id", async () => {
    const h = harness();
    const id = pick(h, "rollback_deploy");
    const out = await h.svc.remediate({ ref: h.recordId, proposalId: id, clientId: "cli-1" });
    const undone = await h.svc.undo({ actionId: out.actionId, clientId: "cli-1" });
    expect(undone).toEqual({ actionId: out.actionId, status: "undone", nonHuman: false });
    expect(h.confirms).toEqual(["argocd/rollback pay-app@6", "argocd/rollback pay-app@7"]);
    const writes = h.dispatched.filter((a) => a.type === "argocd.app.rollback");
    expect(writes.map((a) => (a.payload as { input: unknown }).input)).toEqual([
      { name: "pay-app", id: 6 },
      { name: "pay-app", id: 7 },
    ]);
    expect(getProposalByAction(fixture.db, out.actionId)).toMatchObject({ undo_status: "undone" });
    // Undone once: a second undo is refused and dispatches nothing more.
    const before = h.dispatched.length;
    await expect(h.svc.undo({ actionId: out.actionId, clientId: "cli-1" })).rejects.toMatchObject({
      code: "ERR_UNDO_REFUSED",
      message: "that action was already undone",
    });
    expect(h.dispatched).toHaveLength(before);
  });

  test("audit replay reads the proposal, the prompts, the decisions and the undo, byte-identical twice", async () => {
    const h = harness();
    const id = pick(h, "rollback_deploy");
    const out = await h.svc.remediate({ ref: h.recordId, proposalId: id, clientId: "cli-1" });
    await h.svc.undo({ actionId: out.actionId, clientId: "cli-1" });
    const a = JSON.stringify(
      replayIncident(fixture.db, h.recordId, chainVerifiers(fixture.localIndex)),
    );
    const b = JSON.stringify(
      replayIncident(fixture.db, h.recordId, chainVerifiers(fixture.localIndex)),
    );
    expect(a).toBe(b);
    const replay = JSON.parse(a) as {
      proposals: {
        items: Array<{ id: string; status: string; kind: string; undoStatus: string | null }>;
      };
      actions: unknown[];
    };
    const mine = replay.proposals.items.find((p) => p.id === id);
    expect(mine).toMatchObject({
      kind: "rollback_deploy",
      status: "executed",
      undoStatus: "undone",
    });
    expect(a).toContain("Proposed by: the incident engine");
  });
});

describe("denial, failure, busy, stale, expired", () => {
  test("the owner declining marks it denied and dispatches no write", async () => {
    const h = harness();
    h.setAnswer({ approved: false });
    const id = pick(h, "acknowledge");
    const out = await h.svc.remediate({ ref: h.recordId, proposalId: id, clientId: "cli-1" });
    expect(out.status).toBe("denied");
    expect(h.dispatched.some((a) => a.type === "pagerduty.incident.acknowledge")).toBe(false);
    expect(getProposal(fixture.db, id)?.status).toBe("denied");
    expect(out.undoable).toBe(false);
  });

  test("an approval that did not come from a person is a decline, flagged nonHuman", async () => {
    const h = harness();
    h.setAnswer({ approved: true, source: "auto" });
    const out = await h.svc.remediate({
      ref: h.recordId,
      proposalId: pick(h, "acknowledge"),
      clientId: "cli-1",
    });
    expect(out).toMatchObject({ status: "denied", nonHuman: true });
  });

  test("a throwing executor marks the proposal failed and reports a bounded, control-free reason", async () => {
    const h = harness();
    const throwing = createRemediation({
      db: fixture.db,
      makeExecutor: () => ({
        execute: async () => {
          throw new Error(`boom\n${"x".repeat(500)}`);
        },
      }),
      bindingsFor: () => undefined,
      dependsOn: () => new Map(),
      now: () => NOW,
    });
    const id =
      throwing.proposals(h.recordId).proposals.find((p) => p.kind === "acknowledge")?.id ?? "";
    const out = await throwing.remediate({ ref: h.recordId, proposalId: id, clientId: "c" });
    expect(out.status).toBe("failed");
    expect(out.reason?.length).toBe(200);
    expect(out.reason).not.toContain("\n");
    expect(getProposal(fixture.db, id)?.status).toBe("failed");
    expect(typeof new RemediationError("ERR_ADVISORY_MODE", "x").code).toBe("string");
  });

  test("a non-Error throw is reported as text", async () => {
    const h = harness();
    const svc = createRemediation({
      db: fixture.db,
      makeExecutor: () => ({
        execute: async () => {
          throw "plain";
        },
      }),
      bindingsFor: () => undefined,
      dependsOn: () => new Map(),
      now: () => NOW,
    });
    const id = svc.proposals(h.recordId).proposals.find((p) => p.kind === "close")?.id ?? "";
    expect((await svc.remediate({ ref: h.recordId, proposalId: id, clientId: "c" })).reason).toBe(
      "plain",
    );
  });

  test("two concurrent remediations of one proposal: exactly one runs, the other is ERR_PROPOSAL_BUSY", async () => {
    const h = harness();
    const id = pick(h, "acknowledge");
    const settled = await Promise.allSettled([
      h.svc.remediate({ ref: h.recordId, proposalId: id, clientId: "a" }),
      h.svc.remediate({ ref: h.recordId, proposalId: id, clientId: "b" }),
    ]);
    const ok = settled.filter((s) => s.status === "fulfilled");
    const rejected = settled.filter((s) => s.status === "rejected") as PromiseRejectedResult[];
    expect(ok).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((must(rejected[0]).reason as RemediationError).code).toBe("ERR_PROPOSAL_BUSY");
    expect(h.dispatched.filter((a) => a.type === "pagerduty.incident.acknowledge")).toHaveLength(1);
  });

  test("an executed proposal cannot run again (stale), and nothing is dispatched", async () => {
    const h = harness();
    const id = pick(h, "acknowledge");
    await h.svc.remediate({ ref: h.recordId, proposalId: id, clientId: "a" });
    const n = h.dispatched.length;
    await expect(
      h.svc.remediate({ ref: h.recordId, proposalId: id, clientId: "a" }),
    ).rejects.toMatchObject({
      code: "ERR_PROPOSAL_STALE",
    });
    expect(h.dispatched).toHaveLength(n);
  });

  test("a proposal the record no longer offers is ERR_PROPOSAL_STALE and is marked superseded", async () => {
    const h = harness();
    const id = pick(h, "rollback_deploy");
    fixture.db.run("DELETE FROM item WHERE id = 'argocd:pay-app'");
    await expect(
      h.svc.remediate({ ref: h.recordId, proposalId: id, clientId: "a" }),
    ).rejects.toMatchObject({
      code: "ERR_PROPOSAL_STALE",
    });
    expect(getProposal(fixture.db, id)?.status).toBe("superseded");
    expect(h.makeCalls()).toBe(0);
  });

  test("an expired proposal is ERR_PROPOSAL_EXPIRED until the owner lists again", async () => {
    const h = harness();
    const id = pick(h, "acknowledge");
    fixture.db.run("UPDATE incident_proposal SET expires_at_ms = ? WHERE id = ?", [NOW + 1, id]);
    const later = createRemediation({
      db: fixture.db,
      makeExecutor: () => ({ execute: async () => ({ status: "ok", result: {} }) }),
      bindingsFor: () => undefined,
      dependsOn: () => new Map(),
      now: () => NOW + 10,
    });
    await expect(
      later.remediate({ ref: h.recordId, proposalId: id, clientId: "a" }),
    ).rejects.toMatchObject({
      code: "ERR_PROPOSAL_EXPIRED",
    });
    expect(getProposal(fixture.db, id)?.status).toBe("expired");
    // An explicit listing revives it with a fresh TTL.
    expect(later.proposals(h.recordId).proposals.find((p) => p.id === id)?.status).toBe("proposed");
    const out = await later.remediate({ ref: h.recordId, proposalId: id, clientId: "a" });
    expect(out.status).toBe("executed");
  });

  test("unknown ids, another record's proposal and a malformed id are refused before any claim", async () => {
    const h = harness();
    await expect(
      h.svc.remediate({ ref: h.recordId, proposalId: "prp_x", clientId: "a" }),
    ).rejects.toMatchObject({
      code: "ERR_PROPOSAL_NOT_FOUND",
    });
    await expect(
      h.svc.remediate({ ref: h.recordId, proposalId: "prp_0000000000000000", clientId: "a" }),
    ).rejects.toMatchObject({ code: "ERR_PROPOSAL_NOT_FOUND" });
    await expect(
      h.svc.remediate({
        ref: "inc_ffffffffffffffff",
        proposalId: "prp_0000000000000000",
        clientId: "a",
      }),
    ).rejects.toMatchObject({
      code: "ERR_INCIDENT_NOT_FOUND",
    });
    const id = pick(h, "acknowledge");
    const other = upsertIncidentRecord(fixture.db, {
      record: buildRecord({
        itemId: "pagerduty:OTHER",
        boundService: "payments",
        openedAtMs: OPENED,
      }),
      markdown: "m",
      recordSha256: "h2",
      citedServices: [],
      nowMs: 1,
    });
    await expect(
      h.svc.remediate({ ref: other.recordId, proposalId: id, clientId: "a" }),
    ).rejects.toMatchObject({
      code: "ERR_PROPOSAL_NOT_FOUND",
    });
    expect(h.makeCalls()).toBe(0);
  });

  test("a record that is gone before the call is ERR_INCIDENT_NOT_FOUND and the proposal is untouched", async () => {
    const h = harness();
    const id = pick(h, "acknowledge");
    fixture.db.run("DELETE FROM incident_record_version");
    fixture.db.run("DELETE FROM incident_record");
    await expect(
      h.svc.remediate({ ref: h.recordId, proposalId: id, clientId: "a" }),
    ).rejects.toMatchObject({ code: "ERR_INCIDENT_NOT_FOUND" });
    expect(getProposal(fixture.db, id)?.status).toBe("proposed");
    expect(h.makeCalls()).toBe(0);
  });

  test("a record that vanishes AFTER the claim fails the claimed proposal and builds no executor", async () => {
    const h = harness();
    const id = pick(h, "acknowledge");
    // The action id is minted right before the claim: the record disappears in that breath, so the claim
    // (a write to the proposal table alone) succeeds and the link mint, after it, finds no record.
    const svc = createRemediation({
      db: fixture.db,
      makeExecutor: () => {
        throw new Error("never built");
      },
      bindingsFor: () => undefined,
      dependsOn: () => new Map(),
      now: () => NOW,
      newActionId: () => {
        fixture.db.run("DELETE FROM incident_record_version");
        fixture.db.run("DELETE FROM incident_record");
        return "act_0000000000000001";
      },
    });
    const out = await svc.remediate({ ref: h.recordId, proposalId: id, clientId: "a" });
    expect(out).toMatchObject({ status: "failed", nonHuman: false, undoable: false });
    expect(out.reason).toContain("no incident record has that id");
    expect(getProposal(fixture.db, id)?.status).toBe("failed");
    expect(h.makeCalls()).toBe(0);
    expect(h.dispatched).toEqual([]);
  });

  test("an executor that cannot be built fails the claimed proposal and dispatches nothing", async () => {
    const h = harness();
    const svc = createRemediation({
      db: fixture.db,
      makeExecutor: () => {
        throw new Error("no executor");
      },
      bindingsFor: () => undefined,
      dependsOn: () => new Map(),
      now: () => NOW,
    });
    const id = svc.proposals(h.recordId).proposals.find((p) => p.kind === "acknowledge")?.id ?? "";
    const out = await svc.remediate({ ref: h.recordId, proposalId: id, clientId: "a" });
    expect(out).toMatchObject({ status: "failed", reason: "no executor" });
    expect(getProposal(fixture.db, id)?.status).toBe("failed");
    expect(h.dispatched).toEqual([]);
  });

  test("a gateway that cannot run remediations (ready() false) refuses after the advisory check and before any claim", async () => {
    const h = harness();
    const id = pick(h, "acknowledge");
    const svc = createRemediation({
      db: fixture.db,
      makeExecutor: () => {
        throw new Error("never");
      },
      ready: () => false,
      bindingsFor: () => undefined,
      dependsOn: () => new Map(),
      now: () => NOW,
    });
    await expect(
      svc.remediate({ ref: h.recordId, proposalId: id, clientId: "a" }),
    ).rejects.toMatchObject({ code: "ERR_REMEDIATION_UNAVAILABLE" });
    await expect(
      svc.undo({ actionId: "act_0123456789abcdef", clientId: "a" }),
    ).rejects.toMatchObject({ code: "ERR_REMEDIATION_UNAVAILABLE" });
    expect(getProposal(fixture.db, id)?.status).toBe("proposed");
    // Listing needs no executor.
    expect(svc.proposals(h.recordId).proposals.length).toBeGreaterThan(0);
  });
});

describe("the action is built from the stored row, never from the caller", () => {
  test("the tool and input in the audit row are the stored ones whatever the proposal id names", async () => {
    const h = harness();
    const id = pick(h, "close");
    await h.svc.remediate({ ref: h.recordId, proposalId: id, clientId: "a" });
    const types = h.dispatched.map((a) => a.type);
    expect(types).toContain("pagerduty.incident.resolve");
    expect(types).not.toContain("pagerduty.incident.acknowledge");
    const w = h.dispatched.find((a) => a.type === "pagerduty.incident.resolve");
    expect((must(w).payload as { input: unknown }).input).toEqual({ incidentId: "PD1" });
    expect(w).not.toHaveProperty("origin");
  });
});
