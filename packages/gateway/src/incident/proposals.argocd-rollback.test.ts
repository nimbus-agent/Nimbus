import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { buildCandidate } from "./__fixtures__/candidates.ts";
import { buildRecord } from "./__fixtures__/record-builder.ts";
import type { IncidentRecordV1 } from "./incident-record-types.ts";
import { upsertIncidentRecord } from "./incident-store.ts";
import { claimProposal, finishProposal, syncProposals } from "./proposal-store.ts";
import { type DeriveInput, deriveProposals } from "./proposals.ts";
import { input, putApp, record, SHA, withDeploy } from "./testing/proposals.test-helpers.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});
function db(): Database {
  const d = createMemoryIndexDb();
  dbs.push(d);
  return d;
}

describe("rollback of the correlated deploy (Argo CD)", () => {
  test("rolls back to the history entry before the one the deploy created, with its evidence", () => {
    const d = db();
    putApp(d, "pay-app", [
      { id: 7, revision: `${SHA}` },
      { id: 6, revision: "b".repeat(40) },
      { id: 5, revision: "c".repeat(40) },
    ]);
    const out = deriveProposals(d, input(withDeploy()));
    const rb = out.drafts.find((x) => x.kind === "rollback_deploy");
    expect(rb).toMatchObject({
      toolId: "argocd_app_rollback",
      input: { name: "pay-app", id: 6 },
      reversibility: "reversible",
    });
    expect(rb?.evidence).toMatchObject({
      rule: "deploy_before_open:argocd_history",
      items: ["deployment:d1", "argocd:pay-app"],
      target: "pay-app",
    });
  });

  test("an abbreviated revision matches, and the deploy entry itself is never the target", () => {
    const d = db();
    putApp(d, "pay-app", [
      { id: 3, revision: SHA.slice(0, 7) },
      { id: 2, revision: "d".repeat(40) },
    ]);
    const out = deriveProposals(d, input(withDeploy()));
    expect(out.drafts[0]?.input).toEqual({ name: "pay-app", id: 2 });
  });

  test("the reasons are those of the deployment it rolls back, without a number", () => {
    const d = db();
    putApp(d, "pay-app", [
      { id: 2, revision: SHA },
      { id: 1, revision: "e".repeat(40) },
    ]);
    const base = withDeploy();
    const item = buildCandidate("d1", 5, {
      reasons: [
        { code: "last_before_alert", minutes: 5 },
        { code: "same_commit_as_before", deploymentId: "deployment:d0" },
      ],
    });
    const candidates = {
      items: [buildCandidate("other", 9), item],
      ownTotal: 2,
      dependencyTotal: 0,
    };
    const evidence = (r: IncidentRecordV1): unknown =>
      deriveProposals(d, input(r)).drafts[0]?.evidence;
    expect(evidence({ ...base, change: { ...base.change, candidates } })).toMatchObject({
      reasons: [
        "The last deployment of its service before the alert, 5 min before it",
        "Against: it shipped the same commit as the deployment before it",
      ],
      confidence: null,
    });
    // A record from before the list, and a list that does not hold the deployment.
    expect(evidence(base)).not.toHaveProperty("reasons");
    const without = { ...candidates, items: [buildCandidate("other", 9)] };
    expect(
      evidence({ ...base, change: { ...base.change, candidates: without } }),
    ).not.toHaveProperty("reasons");
  });

  test("ran before: only a rollback of the same application for another incident", () => {
    const d = db();
    for (const app of ["pay-app", "pay-jobs"]) {
      putApp(d, app, [
        { id: 2, revision: SHA },
        { id: 1, revision: "e".repeat(40) },
      ]);
    }
    const other = upsertIncidentRecord(d, {
      record: buildRecord({ itemId: "pagerduty:OLD", boundService: "payments", openedAtMs: 1 }),
      markdown: "m",
      recordSha256: "h1",
      citedServices: [],
      nowMs: 1,
    });
    const id = "prp_aaaaaaaaaaaaaaaa";
    syncProposals(d, {
      recordId: other.recordId,
      version: 1,
      nowMs: 5,
      revive: false,
      drafts: [
        {
          id,
          kind: "rollback_deploy",
          toolId: "argocd_app_rollback",
          input: { name: "pay-jobs", id: 1 },
          evidence: {},
          reversibility: "reversible",
        },
      ],
    });
    const ran = (): unknown[] =>
      deriveProposals(
        d,
        input(withDeploy(), {
          bindings: { argocdApps: ["pay-app", "pay-jobs"], deployEnvironments: ["prod"] },
        }),
      )
        .drafts.filter((x) => x.kind === "rollback_deploy")
        .map((x) => (x.evidence as { ranBefore?: boolean }).ranBefore);
    expect(ran()).toEqual([undefined, undefined]);
    claimProposal(d, id, "act_1", 6);
    finishProposal(d, id, "executed", 7);
    expect(ran()).toEqual([undefined, true]);
    d.run("UPDATE incident_proposal SET undo_status = 'undone' WHERE id = ?", [id]);
    expect(ran()).toEqual([undefined, undefined]);
    d.run("UPDATE incident_proposal SET undo_status = NULL WHERE id = ?", [id]);
    expect(ran()).toEqual([undefined, true]);
    d.run("UPDATE incident_proposal SET input_json = 'damaged' WHERE id = ?", [id]);
    expect(ran()).toEqual([undefined, undefined]);
  });

  test("each unavailable reason is listed with its code", () => {
    const d = db();
    const codes = (r: IncidentRecordV1, over: Partial<DeriveInput> = {}) =>
      deriveProposals(d, input(r, over)).unavailable.map(
        (u) => `${u.kind}:${u.code}${u.app ? `:${u.app}` : ""}`,
      );
    expect(codes(record())).toEqual([
      "rollback_deploy:no_deployment",
      "flag_revert:flag_no_history",
    ]);
    expect(codes(withDeploy(), { bindings: undefined })).toEqual([
      "rollback_deploy:argocd_not_bound",
      "rollback_deploy:ecs_no_history",
      "flag_revert:flag_no_history",
    ]);
    expect(codes(withDeploy())).toContain("rollback_deploy:argocd_app_not_indexed:pay-app");
    putApp(d, "pay-app", [{ id: 9, revision: "f".repeat(40) }]);
    expect(codes(withDeploy())).toContain("rollback_deploy:deploy_not_in_history:pay-app");
    d.run("DELETE FROM item");
    putApp(d, "pay-app", [{ id: 4, revision: SHA }]);
    expect(codes(withDeploy())).toContain("rollback_deploy:no_earlier_history:pay-app");
  });

  test("an app whose metadata is not JSON, has no history array, or has junk entries is 'not in history'", () => {
    const d = db();
    d.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at)
       VALUES ('argocd:pay-app', 'argocd', 'application', 'pay-app', 't', 1, 'not json', 1)`,
    );
    const code = () =>
      deriveProposals(d, input(withDeploy())).unavailable.find((u) => u.app === "pay-app")?.code;
    expect(code()).toBe("deploy_not_in_history");
    d.run("UPDATE item SET metadata = NULL");
    expect(code()).toBe("deploy_not_in_history");
    d.run("UPDATE item SET metadata = ?", [JSON.stringify({ history: "x" })]);
    expect(code()).toBe("deploy_not_in_history");
    d.run("UPDATE item SET metadata = ?", [
      JSON.stringify({ history: [null, { id: "1", revision: SHA }, { id: 1, revision: "" }] }),
    ]);
    expect(code()).toBe("deploy_not_in_history");
  });

  test("at most three applications are considered", () => {
    const d = db();
    const apps = ["a1", "a2", "a3", "a4"];
    for (const a of apps)
      putApp(d, a, [
        { id: 2, revision: SHA },
        { id: 1, revision: "1".repeat(40) },
      ]);
    const out = deriveProposals(
      d,
      input(withDeploy(), { bindings: { argocdApps: apps, deployEnvironments: ["prod"] } }),
    );
    expect(
      out.drafts.filter((x) => x.kind === "rollback_deploy").map((x) => x.input["name"]),
    ).toEqual(["a1", "a2", "a3"]);
  });
});
