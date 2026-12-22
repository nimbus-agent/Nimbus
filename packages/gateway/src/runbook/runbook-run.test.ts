// Phase 10 IC6: running an owner-authored runbook over the REAL ToolExecutor (`buildRemediationExecutor`), real
// SQLite and a fake dispatcher. Each read and action step is one execute(); the owner approves an action through the
// real gate (a typed confirmation for a Wave 4 row) and the audit row carries the incident link and the runbook step.
import { describe, expect, test } from "bun:test";
import { setAdvisory } from "../incident/proposal-store.ts";
import { listRunbookSteps } from "../incident/runbook-step-store.ts";
import { NOW, rejection, SHA, setupRunbookRunTests } from "./testing/runbook-run.test-helpers.ts";

const fixture = setupRunbookRunTests();
const { harness } = fixture;

describe("listing", () => {
  test("shows the runbooks that match, each step with its state, and the files it refused", () => {
    const h = harness();
    const out = h.svc.list(h.recordId);
    expect(out.runbooks.map((r) => r.name)).toEqual(["pay-rollback"]);
    expect(out.errors).toEqual([{ file: "broken.toml", reason: "the file is not valid TOML" }]);
    expect(out.advisory).toBe(false);
    const steps = out.runbooks[0]?.steps ?? [];
    expect(steps[0]).toEqual({ n: 1, kind: "check", text: "Open the dashboard", status: null });
    expect(steps[1]).toMatchObject({
      n: 2,
      kind: "read",
      service: "argocd",
      tool: "argocd_get",
      status: null,
    });
    expect(steps[2]).toMatchObject({
      n: 3,
      kind: "action",
      tool: "argocd_app_rollback",
      wave: 4,
      reversibility: "reversible",
      params: { name: "{binding.argocd_app}", id: 6 },
    });
  });

  test("a named runbook is shown even when it does not match, marked so", () => {
    const h = harness();
    const out = h.svc.list(h.recordId, "checkout-only");
    expect(out.runbooks.map((r) => [r.name, r.matched])).toEqual([["checkout-only", false]]);
  });

  test("no config directory means no runbooks; an unknown record or runbook is refused", async () => {
    const h = harness({ configDir: undefined });
    expect(h.svc.list(h.recordId).runbooks).toEqual([]);
    expect((await rejection(() => h.svc.list("inc_ffffffffffffffff"))).code).toBe(
      "ERR_INCIDENT_NOT_FOUND",
    );
    expect((await rejection(() => harness().svc.list(h.recordId, "nope"))).code).toBe(
      "ERR_RUNBOOK_NOT_FOUND",
    );
    expect((await rejection(() => harness().svc.list(h.recordId, "Bad Name"))).code).toBe(
      "ERR_RUNBOOK_NOT_FOUND",
    );
  });
});

describe("an action step, end to end through the real gate", () => {
  test("interpolates typed values, shows the runbook proposer line, types the confirm text and dispatches once", async () => {
    const h = harness();
    const out = await h.svc.run({
      ref: h.recordId,
      runbook: "pay-rollback",
      step: 3,
      clientId: "cli-1",
    });
    expect(out).toEqual({
      runbook: "pay-rollback",
      step: 3,
      kind: "action",
      actionId: "act_0000000000000001",
      status: "ok",
      nonHuman: false,
    });
    expect(h.confirms).toEqual(["argocd/rollback pay-app@6"]);
    const prompt = h.prompts[0] ?? "";
    expect(prompt).toContain("Proposed by: runbook pay-rollback, step 3");
    expect(prompt).toContain(
      "Reversibility: reversible (declared); nimbus incident undo does not reverse a runbook step",
    );
    expect(prompt).not.toContain("Proposed by: the incident engine");
    expect(h.dispatched.map((a) => a.type)).toEqual(["argocd.before.read", "argocd.app.rollback"]);
    expect(h.dispatched[1]?.payload).toEqual({
      mcpToolId: "argocd_argocd_app_rollback",
      input: { name: "pay-app", id: 6 },
    });
    const row = fixture.db
      .query("SELECT action_json FROM audit_log WHERE action_type = 'argocd.app.rollback'")
      .get() as { action_json: string };
    expect(row.action_json.startsWith(`{"incident":{"id":"${h.recordId}","version":1}`)).toBe(true);
    expect(row.action_json).toContain(
      '"runbookStep":{"runbook":"pay-rollback","step":3,"kind":"action","reversibility":"reversible"}',
    );
    expect(row.action_json).not.toContain('"origin"');
    expect(h.egress.length).toBeGreaterThanOrEqual(2);
    const state = listRunbookSteps(fixture.db, h.recordId, "pay-rollback", storedSha());
    expect(state.map((s) => [s.step, s.status, s.action_id])).toEqual([
      [3, "ok", "act_0000000000000001"],
    ]);
  });

  test("a denial is recorded denied; an approval that did not come from a person is flagged", async () => {
    const h = harness();
    h.setAnswer({ approved: false });
    const denied = await h.svc.run({
      ref: h.recordId,
      runbook: "pay-rollback",
      step: 3,
      clientId: "cli-1",
    });
    expect(denied.status).toBe("denied");
    expect(h.dispatched.map((a) => a.type)).toEqual(["argocd.before.read"]);
    h.setAnswer({ approved: true, source: "auto" });
    const auto = await h.svc.run({
      ref: h.recordId,
      runbook: "pay-rollback",
      step: 3,
      clientId: "cli-1",
    });
    expect(auto).toMatchObject({ status: "denied", nonHuman: true });
    expect(h.svc.list(h.recordId).runbooks[0]?.steps[2]?.status).toBe("denied");
  });

  test("a connector failure is recorded failed with its text flattened", async () => {
    const h = harness({ throwOn: "argocd.app.rollback" });
    const out = await h.svc.run({
      ref: h.recordId,
      runbook: "pay-rollback",
      step: 3,
      clientId: "cli-1",
    });
    expect(out.status).toBe("failed");
    expect(out.reason).not.toContain("\u0007");
    expect(h.svc.list(h.recordId).runbooks[0]?.steps[2]?.status).toBe("failed");
  });

  test("a parameter with no typed value refuses before any executor is built", async () => {
    const h = harness();
    const e = await rejection(
      h.svc.run({ ref: h.recordId, runbook: "pay-rollback", step: 4, clientId: "c" }),
    );
    expect(e.code).toBe("ERR_RUNBOOK_PARAM_REFUSED");
    expect(e.message).toBe("{deploy.sha}: the incident has no correlated deployment");
    expect(h.makes()).toBe(0);
  });

  test("the same step runs once the record has the typed value", async () => {
    const ok = harness({ deployment: true });
    const out = await ok.svc.run({
      ref: ok.recordId,
      runbook: "pay-rollback",
      step: 4,
      clientId: "c",
    });
    expect(out.status).toBe("ok");
    expect(ok.dispatched[1]?.payload).toMatchObject({ input: { sha: SHA } });
  });

  test("advisory mode refuses an action step before anything; a read still runs", async () => {
    const h = harness();
    setAdvisory(fixture.db, true, NOW);
    const e = await rejection(
      h.svc.run({ ref: h.recordId, runbook: "pay-rollback", step: 3, clientId: "c" }),
    );
    expect(e.code).toBe("ERR_ADVISORY_MODE");
    expect(h.makes()).toBe(0);
    expect(h.dispatched).toEqual([]);
    expect(h.svc.list(h.recordId).advisory).toBe(true);
    const read = await h.svc.run({
      ref: h.recordId,
      runbook: "pay-rollback",
      step: 2,
      clientId: "c",
    });
    expect(read.status).toBe("ok");
  });

  test("a step already running is busy; once it ends it can run again", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const h = harness({ onPrompt: () => gate });
    const first = h.svc.run({ ref: h.recordId, runbook: "pay-rollback", step: 3, clientId: "c" });
    await new Promise((r) => setTimeout(r, 10));
    const e = await rejection(
      h.svc.run({ ref: h.recordId, runbook: "pay-rollback", step: 3, clientId: "c" }),
    );
    expect(e.code).toBe("ERR_RUNBOOK_STEP_BUSY");
    release();
    expect((await first).status).toBe("ok");
    const again = await h.svc.run({
      ref: h.recordId,
      runbook: "pay-rollback",
      step: 3,
      clientId: "c",
    });
    expect(again.status).toBe("ok");
  });

  test("a gateway that cannot build an executor refuses", async () => {
    const h = harness({ ready: () => false });
    const e = await rejection(
      h.svc.run({ ref: h.recordId, runbook: "pay-rollback", step: 2, clientId: "c" }),
    );
    expect(e.code).toBe("ERR_RUNBOOK_UNAVAILABLE");
  });
});

function storedSha(): string {
  const row = fixture.db
    .query("SELECT runbook_sha256 FROM incident_runbook_step LIMIT 1")
    .get() as {
    runbook_sha256: string;
  };
  return row.runbook_sha256;
}
