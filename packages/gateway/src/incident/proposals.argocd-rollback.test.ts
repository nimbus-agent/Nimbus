import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { buildRecord } from "./__fixtures__/record-builder.ts";
import type { IncidentRecordV1 } from "./incident-record-types.ts";
import { upsertIncidentRecord } from "./incident-store.ts";
import { claimProposal, finishProposal, syncProposals } from "./proposal-store.ts";
import {
  CONFIDENCE_WEIGHTS,
  type DeriveInput,
  deriveProposals,
  RECENCY_WINDOW_MS,
  sameRevision,
} from "./proposals.ts";
import {
  input,
  must,
  NOW,
  putApp,
  record,
  SHA,
  withDeploy,
} from "./testing/proposals.test-helpers.ts";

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
  test("rolls back to the history entry before the one the deploy created, with printed confidence", () => {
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
      confidence: 40 + 20 + 15,
    });
    expect(rb?.evidence).toMatchObject({
      rule: "deploy_before_open:argocd_history",
      items: ["deployment:d1", "argocd:pay-app"],
      target: "pay-app",
    });
    const terms = (must(rb).evidence as { confidence: { terms: unknown[]; total: number } })
      .confidence;
    expect(terms.terms).toEqual([
      { name: "deploy_in_window", weight: 40, met: true },
      { name: "deploy_env_bound", weight: 20, met: true },
      { name: "prior_success", weight: 25, met: false },
      { name: "recency", weight: 15, met: true },
    ]);
    expect(terms.total).toBe(75);
    expect(Object.values(CONFIDENCE_WEIGHTS).reduce((a, b) => a + b, 0)).toBe(100);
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

  test("environment not bound and an old record lower the score; a prior success on the service raises it", () => {
    const d = db();
    putApp(d, "pay-app", [
      { id: 2, revision: SHA },
      { id: 1, revision: "e".repeat(40) },
    ]);
    const old = withDeploy();
    const stale = {
      ...old,
      trigger: {
        ...old.trigger,
        opened: { ms: NOW - RECENCY_WINDOW_MS - 1, basis: "provider" as const },
      },
    };
    const out = deriveProposals(
      d,
      input(stale, { bindings: { argocdApps: ["pay-app"], deployEnvironments: ["staging"] } }),
    );
    expect(out.drafts[0]?.confidence).toBe(40);
    // A prior executed rollback of another record of the same service.
    const other = upsertIncidentRecord(d, {
      record: buildRecord({ itemId: "pagerduty:OLD", boundService: "payments", openedAtMs: 1 }),
      markdown: "m",
      recordSha256: "h1",
      citedServices: [],
      nowMs: 1,
    });
    syncProposals(d, {
      recordId: other.recordId,
      version: 1,
      nowMs: 5,
      revive: false,
      drafts: [
        {
          id: "prp_aaaaaaaaaaaaaaaa",
          kind: "rollback_deploy",
          toolId: "argocd_app_rollback",
          input: { name: "x", id: 1 },
          evidence: {},
          confidence: 50,
          reversibility: "reversible",
        },
      ],
    });
    claimProposal(d, "prp_aaaaaaaaaaaaaaaa", "act_1", 6);
    finishProposal(d, "prp_aaaaaaaaaaaaaaaa", "executed", 7);
    expect(deriveProposals(d, input(withDeploy())).drafts[0]?.confidence).toBe(100);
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

  test("sameRevision: exact, abbreviated either way, and never a short or different one", () => {
    expect(sameRevision(SHA, SHA.toUpperCase())).toBe(true);
    expect(sameRevision(SHA, SHA.slice(0, 7))).toBe(true);
    expect(sameRevision(SHA.slice(0, 7), SHA)).toBe(true);
    expect(sameRevision(SHA, SHA.slice(0, 6))).toBe(false);
    expect(sameRevision(SHA, "b".repeat(40))).toBe(false);
  });
});
