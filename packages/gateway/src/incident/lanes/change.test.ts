import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../../connectors/connector-sync-test-helpers.ts";
import {
  configMap,
  HOUR,
  resolverFor,
  SHA,
  serviceConfig,
  T0,
  writeCiRun,
  writeDeployment,
  writeMergedPr,
} from "../__fixtures__/index-writers.ts";
import { writePagerdutyIncident } from "../__fixtures__/trigger-writers.ts";
import { changeLane, skippedChange } from "./change.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});
function db(): Database {
  const d = createMemoryIndexDb();
  dbs.push(d);
  return d;
}

const cfg = serviceConfig();
const resolver = resolverFor(cfg);
const OPEN = T0 + HOUR / 2;

function input(triggerItemId: string, openedAtMs = OPEN, c = cfg) {
  return { cfg: c, configs: configMap(c), triggerItemId, openedAtMs };
}

describe("lane 2, change", () => {
  test("the deployment inside the window, its PR (graph route) and CI run (graph route) with the rules", () => {
    const d = db();
    const dep = writeDeployment(d, resolver);
    writeMergedPr(d, resolver);
    writeCiRun(d, resolver);
    const trig = writePagerdutyIncident(
      d,
      { id: "PD1", openedAtMs: OPEN, priority: "P1" },
      resolver,
    );
    const r = changeLane(d, input(trig));
    expect(r.lane.deployment).toMatchObject({
      id: dep,
      sha: SHA,
      minutesBeforeOpen: 30,
      rule: "last_deployment_before_open",
    });
    expect(r.lane.pr).toMatchObject({
      rule: "graph:deployed+merged_as",
      additions: 12,
      deletions: 3,
      changedFiles: 2,
    });
    expect(r.lane.ci).toMatchObject({ rule: "graph:built_by", conclusion: "success" });
    expect(r.lane.skipped).toBeNull();
    expect(r.gaps).toEqual([]);
  });

  test("the graph edge, which only repeats the timing, is no longer read", () => {
    const d = db();
    writeDeployment(d, resolver);
    const trig = writePagerdutyIncident(d, { id: "PD1", openedAtMs: OPEN }, resolver);
    expect(changeLane(d, input(trig)).lane.graphCorrelated).toBeNull();
  });

  test("the candidates come with it, also when the service itself was not deployed", () => {
    const d = db();
    expect(changeLane(d, input("pagerduty:x")).lane.candidates).toEqual({
      items: [],
      ownTotal: 0,
      dependencyTotal: 0,
    });
    const ledger = serviceConfig({ serviceId: "ledger", repos: [] });
    const both = serviceConfig({ dependsOn: ["ledger", "nobody"] });
    writeDeployment(d, resolverFor(both, ledger), { service: "ledger" });
    const r = changeLane(d, {
      ...input("pagerduty:x", OPEN, both),
      configs: configMap(both, ledger),
    });
    expect(r.lane.deployment).toBeNull();
    expect(r.lane.candidates).toMatchObject({ items: [{ service: "ledger" }], dependencyTotal: 1 });
    expect(r.gaps.map((g) => g.detail).join(" ")).toContain("`nobody`");
  });

  test("the SQL fallback finds the PR and the CI run when the graph has no edges", () => {
    const d = db();
    writeDeployment(d, resolver);
    writeMergedPr(d, resolver);
    writeCiRun(d, resolver);
    d.run("DELETE FROM graph_relation WHERE type IN ('deployed','built_by','merged_as')");
    // No writer fills this column today, so the test does.
    d.run(
      "UPDATE deployment_items SET ci_run_external_id = 'github_actions:acme/payment-service#run-7412'",
    );
    const r = changeLane(d, input("pagerduty:x"));
    expect(r.lane.pr?.rule).toBe("merge_commit_sha");
    expect(r.lane.ci?.rule).toBe("ci_run_external_id");
  });

  test("outside the window is not a candidate; the gap carries the distance", () => {
    const d = db();
    writeDeployment(d, resolver, { startedAtMs: T0 });
    const r = changeLane(d, input("pagerduty:x", T0 + 61 * 60_000));
    expect(r.lane.deployment).toBeNull();
    expect(r.gaps[0]?.detail).toContain("61 minutes before");
    expect(r.gaps[0]?.detail).toContain("window of 60 minutes");
    // the minutes shown are floored, but the window is compared in milliseconds: 60 min 30 s is outside it
    expect(
      changeLane(d, input("pagerduty:x", T0 + 60 * 60_000 + 30_000)).lane.deployment,
    ).toBeNull();
    // at exactly the window it is a candidate
    expect(changeLane(d, input("pagerduty:x", T0 + 60 * 60_000)).lane.deployment).not.toBeNull();
  });

  test("a deployment at the open instant is excluded (strictly before)", () => {
    const d = db();
    writeDeployment(d, resolver, { startedAtMs: OPEN });
    const r = changeLane(d, input("pagerduty:x", OPEN));
    expect(r.lane.deployment).toBeNull();
    expect(r.gaps[0]?.detail).toContain("No deployment");
    // Only reported deployments are read, so connecting a CI tool would not help.
    expect(r.gaps[0]?.remediation).toContain("POST /v1/deployments");
    expect(r.gaps[0]?.remediation).not.toContain("connector");
  });

  test("no deployment at all, and a non-prod deployment, give the specific gap", () => {
    const d = db();
    expect(changeLane(d, input("pagerduty:x")).gaps[0]?.category).toBe("missing_entity_type");
    writeDeployment(d, resolver, { environment: "staging" });
    expect(changeLane(d, input("pagerduty:x")).lane.deployment).toBeNull();
  });

  test("an annotated deployment with no run id has no CI link; the gap says so, not that no CI ran", () => {
    const d = db();
    writeDeployment(d, resolver, { runId: null });
    writeMergedPr(d, resolver);
    const r = changeLane(d, input("pagerduty:x"));
    expect(r.lane.ci).toBeNull();
    expect(r.lane.pr).not.toBeNull();
    expect(r.gaps.map((g) => g.detail).join(" ")).toContain("no CI run link");
  });

  test("a GitLab repository gets the forge gap and no PR", () => {
    const d = db();
    const gl = serviceConfig({
      repos: [{ provider: "gitlab", providerId: "acme/payment-service" }],
    });
    writeDeployment(d, resolverFor(gl));
    const r = changeLane(d, input("pagerduty:x", OPEN, gl));
    expect(r.lane.pr).toBeNull();
    expect(r.gaps.map((g) => g.detail).join(" ")).toContain("gitlab");
  });

  test("a CI run named by the deployment but absent from the index is a missing_connector gap", () => {
    const d = db();
    writeDeployment(d, resolver, { runId: "7412" });
    const r = changeLane(d, input("pagerduty:x"));
    expect(r.lane.ci).toBeNull();
    expect(r.gaps).toEqual([
      {
        category: "missing_connector",
        detail: "The CI run behind this deployment is not in the index.",
      },
    ]);
  });

  test("a run of a CI service whose runs cannot be matched is not called missing", () => {
    const d = db();
    writeDeployment(d, resolver, { runId: "88", provider: "jenkins" });
    const r = changeLane(d, input("pagerduty:x"));
    expect(r.lane.ci).toBeNull();
    expect(r.gaps.map((g) => g.category)).toEqual(["missing_relation_emit"]);
    expect(r.gaps[0]?.detail).toStartWith("A run of `jenkins` cannot be matched to a deployment");
  });

  test("skippedChange carries the reason", () => {
    expect(skippedChange("unbound").lane).toMatchObject({ skipped: "unbound", deployment: null });
    expect(skippedChange("unbound").lane.candidates).toBeUndefined();
    expect(skippedChange("no_open_time").lane.skipped).toBe("no_open_time");
  });
});
