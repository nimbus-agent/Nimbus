import { describe, expect, test } from "bun:test";
import { DEPLOYMENT, NOW, pick } from "../../test/helpers/remediation-harness.ts";
import { getProposal, setAdvisory } from "./proposal-store.ts";
import { blastForPrompt, createRemediation } from "./remediation.ts";
import { setupRemediationTests } from "./testing/remediation.test-helpers.ts";

const fixture = setupRemediationTests();
const { harness } = fixture;

describe("the dry run (Phase 17): the before-state reads only, never the write", () => {
  test("a rollback dry run reads once, predicts the move, prompts for nothing and leaves the proposal open", async () => {
    const h = harness();
    const id = pick(h, "rollback_deploy");
    const out = await h.svc.dryRun({ ref: h.recordId, proposalId: id, clientId: "cli-1" });
    expect(out.proposalId).toBe(id);
    expect(out.toolId).toBe("argocd_app_rollback");
    expect(out.before.status).toBe("ok");
    expect(out.prediction).toEqual({
      verdict: "would_change",
      text: "the application moves from history 7 back to the revision of history 6",
    });
    expect(out.label).toContain("not asked to simulate");
    expect(h.prompts).toEqual([]);
    expect(h.confirms).toEqual([]);
    expect(h.dispatched.map((a) => a.type)).toEqual(["argocd.before.read"]);
    const stored = getProposal(fixture.db, id);
    expect(stored?.status).toBe("proposed");
    expect(stored?.action_id).toBeNull();
    expect(stored?.captured_json).toBeNull();
    // The read is audited with the incident link; the write is not audited at all.
    const rows = fixture.db.query("SELECT action_type, action_json FROM audit_log").all() as Array<{
      action_type: string;
      action_json: string;
    }>;
    expect(rows.map((r) => r.action_type)).toEqual(["argocd.before.read"]);
    expect(rows[0]?.action_json).toContain(`"incident":{"id":"${h.recordId}"`);
    expect(h.egress).toHaveLength(1);
  });

  test("the listing says what --dry-run can do for each proposal", () => {
    const h = harness();
    const view = h.svc.proposals(h.recordId).proposals;
    expect(view.find((p) => p.kind === "rollback_deploy")?.dryRun).toBe("predicted");
    expect(view.find((p) => p.kind === "acknowledge")?.dryRun).toBe("current_state");
  });

  test("an alert proposal shows the current state and predicts nothing", async () => {
    const h = harness();
    const id = pick(h, "acknowledge");
    const out = await h.svc.dryRun({ ref: h.recordId, proposalId: id, clientId: "cli-1" });
    expect(out.prediction.verdict).toBe("none");
    expect(h.prompts).toEqual([]);
    expect(h.dispatched.every((a) => a.type.endsWith(".before.read"))).toBe(true);
  });

  test("advisory mode refuses a dry run before any read or executor, like remediate (I57 (b))", async () => {
    const h = harness();
    const id = pick(h, "rollback_deploy");
    setAdvisory(fixture.db, true, NOW);
    await expect(
      h.svc.dryRun({ ref: h.recordId, proposalId: id, clientId: "cli-1" }),
    ).rejects.toMatchObject({ code: "ERR_ADVISORY_MODE" });
    expect(h.makeCalls()).toBe(0);
    expect(h.dispatched).toEqual([]);
  });

  test("a real run's executor is never built for a dry run; a dry run's always is", async () => {
    const seen: (boolean | undefined)[] = [];
    const h = harness();
    const id = pick(h, "acknowledge");
    const svc = createRemediation({
      db: fixture.db,
      makeExecutor: (o) => {
        seen.push(o.dryRun);
        return {
          execute: async () => ({ status: "ok", result: {} }),
          readBeforeOnly: async () => ({ status: "no_reader" }),
        };
      },
      bindingsFor: () => undefined,
      dependsOn: () => new Map(),
      now: () => NOW,
    });
    await svc.dryRun({ ref: h.recordId, proposalId: id, clientId: "a" });
    await svc.remediate({ ref: h.recordId, proposalId: id, clientId: "a" });
    expect(seen).toEqual([true, undefined]);
  });

  test("a running proposal is ERR_PROPOSAL_BUSY, an expired-status one ERR_PROPOSAL_EXPIRED", async () => {
    const h = harness();
    const id = pick(h, "rollback_deploy");
    fixture.db.run("UPDATE incident_proposal SET status = 'executing' WHERE id = ?", [id]);
    await expect(
      h.svc.dryRun({ ref: h.recordId, proposalId: id, clientId: "a" }),
    ).rejects.toMatchObject({ code: "ERR_PROPOSAL_BUSY" });
    fixture.db.run("UPDATE incident_proposal SET status = 'expired' WHERE id = ?", [id]);
    await expect(
      h.svc.dryRun({ ref: h.recordId, proposalId: id, clientId: "a" }),
    ).rejects.toMatchObject({ code: "ERR_PROPOSAL_EXPIRED" });
    expect(h.dispatched).toEqual([]);
  });

  test("an executor without a dry run reads nothing and predicts nothing", async () => {
    const h = harness();
    const id = pick(h, "rollback_deploy");
    const svc = createRemediation({
      db: fixture.db,
      makeExecutor: () => ({ execute: async () => ({ status: "ok", result: {} }) }),
      bindingsFor: () => ({ argocdApps: ["pay-app"], deployEnvironments: ["prod"] }),
      dependsOn: () => new Map([["checkout", ["payments"]]]),
      now: () => NOW,
    });
    const out = await svc.dryRun({ ref: h.recordId, proposalId: id, clientId: "a" });
    expect(out.before).toEqual({ status: "no_reader" });
    expect(out.prediction.verdict).toBe("none");
  });

  test("refusals: a malformed id, another record's or a missing proposal, one not open, an expired one, a stale one, not ready", async () => {
    const h = harness();
    const id = pick(h, "rollback_deploy");
    const call = (proposalId: string) =>
      h.svc.dryRun({ ref: h.recordId, proposalId, clientId: "a" });
    await expect(call("nope")).rejects.toMatchObject({ code: "ERR_PROPOSAL_NOT_FOUND" });
    await expect(call("prp_0000000000000000")).rejects.toMatchObject({
      code: "ERR_PROPOSAL_NOT_FOUND",
    });
    fixture.db.run("UPDATE incident_proposal SET status = 'denied' WHERE id = ?", [id]);
    await expect(call(id)).rejects.toMatchObject({ code: "ERR_PROPOSAL_STALE" });
    fixture.db.run(
      "UPDATE incident_proposal SET status = 'proposed', expires_at_ms = ? WHERE id = ?",
      [NOW, id],
    );
    await expect(call(id)).rejects.toMatchObject({ code: "ERR_PROPOSAL_EXPIRED" });
    fixture.db.run("UPDATE incident_proposal SET expires_at_ms = ?, input_json = ? WHERE id = ?", [
      NOW + 60_000,
      JSON.stringify({ name: "pay-app", id: 5 }),
      id,
    ]);
    await expect(call(id)).rejects.toMatchObject({ code: "ERR_PROPOSAL_STALE" });
    expect(getProposal(fixture.db, id)?.status).toBe("proposed");
    const notReady = createRemediation({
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
      notReady.dryRun({ ref: h.recordId, proposalId: id, clientId: "a" }),
    ).rejects.toMatchObject({ code: "ERR_REMEDIATION_UNAVAILABLE" });
    expect(h.dispatched).toEqual([]);
  });
});

describe("Phase 17 one-tap rollback: the blast radius in the prompt", () => {
  test("remediate shows the blast radius derived NOW: the bound service, its environment and its dependents", async () => {
    const h = harness();
    const id = pick(h, "rollback_deploy");
    await h.svc.remediate({ ref: h.recordId, proposalId: id, clientId: "cli-1" });
    const prompt = h.prompts[0] ?? "";
    expect(prompt).toContain(
      `Blast radius: service payments, environment ${DEPLOYMENT.environment ?? "unknown"}`,
    );
    expect(prompt).toContain("Depends on it: checkout");
    expect(prompt).not.toContain("as recorded");
  });

  test("a depends_on change between listing and running shows the new dependents (the run re-derives before it claims)", async () => {
    let graph = new Map<string, readonly string[]>([["checkout", ["payments"]]]);
    const h = harness({ dependsOn: () => graph });
    const id = pick(h, "rollback_deploy");
    graph = new Map([
      ["checkout", ["payments"]],
      ["ledger", ["payments"]],
    ]);
    await h.svc.remediate({ ref: h.recordId, proposalId: id, clientId: "cli-1" });
    expect(h.prompts[0]).toContain("Depends on it: checkout, ledger");
  });

  test("a configured name that is not a plain id reaches the prompt only as the unverified line", async () => {
    const h = harness({ dependsOn: () => new Map([["web\u202Echeckout", ["payments"]]]) });
    await h.svc.remediate({
      ref: h.recordId,
      proposalId: pick(h, "rollback_deploy"),
      clientId: "cli-1",
    });
    const prompt = h.prompts[0] ?? "";
    expect(prompt).toContain(
      "Blast radius: not shown - a name in it is not a plain configuration id; check depends_on before approving",
    );
    expect(prompt).not.toContain("\u202E");
  });

  test("undo shows the blast radius as recorded when the action ran", async () => {
    const h = harness();
    const out = await h.svc.remediate({
      ref: h.recordId,
      proposalId: pick(h, "rollback_deploy"),
      clientId: "cli-1",
    });
    await h.svc.undo({ actionId: out.actionId, clientId: "cli-1" });
    expect(h.prompts[1]).toContain(
      "Blast radius (as recorded when the action ran): service payments",
    );
  });
});

describe("blastForPrompt (the names a prompt may carry)", () => {
  const ok = {
    blast: {
      service: "payments",
      environment: "prod",
      dependents: ["a"],
      dependentsTruncated: false,
    },
  };
  test("a well-formed evidence blast passes through, with the recorded flag", () => {
    expect(blastForPrompt(ok, true)).toEqual({
      service: "payments",
      environment: "prod",
      dependents: ["a"],
      dependentsTruncated: false,
      recorded: true,
    });
  });
  test("no blast in the evidence gives undefined (the prompt says not recorded)", () => {
    for (const e of [null, "x", {}]) expect(blastForPrompt(e, false)).toBeUndefined();
  });
  test("a blast that is not all configuration ids gives the unverified form, never a silent omission", () => {
    const bad: unknown[] = [
      { blast: null },
      { blast: { ...ok.blast, service: "payments" } },
      { blast: { ...ok.blast, environment: "prod\u202E" } },
      { blast: { ...ok.blast, dependents: "a" } },
      { blast: { ...ok.blast, dependents: ["bad name"] } },
      { blast: { ...ok.blast, dependents: Array.from({ length: 21 }, (_, i) => `s${String(i)}`) } },
      { blast: { ...ok.blast, dependentsTruncated: 1 } },
    ];
    for (const b of bad) {
      expect(blastForPrompt(b, false)).toEqual({ unverified: true, recorded: false });
    }
  });
});
