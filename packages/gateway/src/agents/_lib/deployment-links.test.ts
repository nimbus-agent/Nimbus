import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../../connectors/connector-sync-test-helpers.ts";
import { dbRun } from "../../db/write.ts";
import {
  HOUR,
  resolverFor,
  SHA,
  serviceConfig,
  T0,
  writeCiRun,
  writeDeployment,
  writeMergedPr,
} from "../../incident/__fixtures__/index-writers.ts";
import {
  selectChangeForDeployment,
  selectChangesForDeployments,
  selectCiRunForDeployment,
  whyNoCiRun,
} from "./deployment-links.ts";
import { selectLastDeploymentBefore } from "./oncall-queries.ts";
import type { OncallDeployment } from "./oncall-types.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

const resolver = resolverFor(serviceConfig());
const PULL_REQUEST = "github:acme/payment-service#501";
const CI_RUN = "github_actions:acme/payment-service#run-7412";

function index(): Database {
  const d = createMemoryIndexDb();
  dbs.push(d);
  return d;
}

/** The deployment as every caller gets it: read back from the index, never made by hand. */
function deploymentIn(d: Database): OncallDeployment {
  const found = selectLastDeploymentBefore(d, "payment-service", ["prod"], T0 + HOUR);
  if (found === null) throw new Error("the fixture wrote no deployment");
  return found;
}

/** As if indexed before the gateway made these links. */
function forgetLinks(d: Database): void {
  dbRun(d, "DELETE FROM graph_relation WHERE type IN ('deployed','built_by','merged_as')");
}

describe("the pull request a deployment shipped", () => {
  test("is found whichever of the two was indexed first", () => {
    const deploymentFirst = index();
    writeDeployment(deploymentFirst, resolver);
    writeMergedPr(deploymentFirst, resolver);
    const pullRequestFirst = index();
    writeMergedPr(pullRequestFirst, resolver);
    writeDeployment(pullRequestFirst, resolver);
    for (const d of [deploymentFirst, pullRequestFirst]) {
      expect(selectChangeForDeployment(d, deploymentIn(d), ["github"])).toEqual({
        change: {
          id: PULL_REQUEST,
          title: "Mitigate payment latency",
          url: null,
          service: "github",
          mergedAtMs: T0,
          additions: 12,
          deletions: 3,
          changedFiles: 2,
        },
        rule: "graph:deployed+merged_as",
      });
    }
  });

  test("is found for a deployment reported with a short commit id", () => {
    const d = index();
    writeMergedPr(d, resolver);
    writeDeployment(d, resolver, { sha: SHA.slice(0, 7) });
    expect(selectChangeForDeployment(d, deploymentIn(d), ["github"])?.change.id).toBe(PULL_REQUEST);
  });

  test("is not guessed when a short commit id fits two merges", () => {
    const d = index();
    writeMergedPr(d, resolver);
    writeMergedPr(d, resolver, { number: 502, sha: `${SHA.slice(0, 7)}${"0".repeat(33)}` });
    writeDeployment(d, resolver, { sha: SHA.slice(0, 7) });
    expect(selectChangeForDeployment(d, deploymentIn(d), ["github"])).toBeNull();
  });

  test("is matched by merge commit without the links, among the service's own forges only", () => {
    const d = index();
    writeMergedPr(d, resolver);
    writeDeployment(d, resolver);
    forgetLinks(d);
    const deployment = deploymentIn(d);
    const matched = selectChangeForDeployment(d, deployment, ["github"]);
    expect(matched?.change.id).toBe(PULL_REQUEST);
    expect(matched?.rule).toBe("merge_commit_sha");
    expect(selectChangeForDeployment(d, deployment, ["gitlab"])).toBeNull();
    expect(selectChangeForDeployment(d, deployment, [])).toBeNull();
    expect(selectChangeForDeployment(d, { ...deployment, sha: "" }, ["github"])).toBeNull();
  });

  test("line counts that were not recorded are null, not zero", () => {
    const d = index();
    writeMergedPr(d, resolver);
    writeDeployment(d, resolver);
    dbRun(d, "UPDATE item SET metadata = '{}' WHERE type = 'pr'");
    expect(selectChangeForDeployment(d, deploymentIn(d), ["github"])?.change).toMatchObject({
      mergedAtMs: null,
      additions: null,
      deletions: null,
      changedFiles: null,
    });
  });
});

describe("the CI run that built a deployment", () => {
  test("is found by the run id the deployment was reported with, whichever was indexed first", () => {
    const deploymentFirst = index();
    writeDeployment(deploymentFirst, resolver);
    writeCiRun(deploymentFirst, resolver, { conclusion: "failure" });
    const runFirst = index();
    writeCiRun(runFirst, resolver, { conclusion: "failure" });
    writeDeployment(runFirst, resolver, { sha: SHA.slice(0, 7) });
    for (const d of [deploymentFirst, runFirst]) {
      expect(selectCiRunForDeployment(d, deploymentIn(d))).toEqual({
        ciRun: {
          id: CI_RUN,
          title: "Deploy run",
          url: null,
          service: "github_actions",
          conclusion: "failure",
          atMs: T0,
        },
        rule: "graph:built_by",
      });
    }
  });

  test("is found by the stored CI run id, by the item's id or the provider's", () => {
    const d = index();
    writeCiRun(d, resolver);
    const id = writeDeployment(d, resolver, { runId: null });
    const deployment = { ...deploymentIn(d), id };
    for (const ciRunExternalId of [CI_RUN, CI_RUN.slice("github_actions:".length)]) {
      const found = selectCiRunForDeployment(d, { ...deployment, ciRunExternalId });
      expect(found?.ciRun.id).toBe(CI_RUN);
      expect(found?.rule).toBe("ci_run_external_id");
    }
    expect(selectCiRunForDeployment(d, { ...deployment, ciRunExternalId: "" })).toBeNull();
  });

  test("a run with no recorded result has a null conclusion", () => {
    const d = index();
    writeDeployment(d, resolver);
    writeCiRun(d, resolver);
    dbRun(d, "UPDATE item SET metadata = NULL WHERE type = 'ci_run'");
    expect(selectCiRunForDeployment(d, deploymentIn(d))?.ciRun.conclusion).toBeNull();
  });
});

describe("why there is no CI run", () => {
  function reasonFor(d: Database): string {
    const deployment = deploymentIn(d);
    expect(selectCiRunForDeployment(d, deployment)).toBeNull();
    return whyNoCiRun(d, deployment);
  }

  test("the deployment was reported without a run id", () => {
    const d = index();
    writeDeployment(d, resolver, { runId: null });
    writeCiRun(d, resolver);
    expect(reasonFor(d)).toBe("not_reported");
  });

  test("the run it names is not in the index, or ran for another commit", () => {
    const absent = index();
    writeDeployment(absent, resolver);
    expect(reasonFor(absent)).toBe("not_indexed");
    const otherCommit = index();
    writeDeployment(otherCommit, resolver);
    writeCiRun(otherCommit, resolver, { sha: "f".repeat(40) });
    expect(reasonFor(otherCommit)).toBe("not_indexed");
  });

  test("runs of its CI service cannot be matched", () => {
    const d = index();
    writeDeployment(d, resolver, { provider: "jenkins" });
    expect(reasonFor(d)).toBe("unsupported_provider");
  });

  test("a stored CI run id that leads nowhere means the run is not in the index", () => {
    const d = index();
    writeDeployment(d, resolver, { runId: null });
    const deployment = { ...deploymentIn(d), ciRunExternalId: "acme/other#run-1" };
    expect(selectCiRunForDeployment(d, deployment)).toBeNull();
    expect(whyNoCiRun(d, deployment)).toBe("not_indexed");
  });
});

test("the pull requests of several deployments in one go: each as it would be found alone", () => {
  const d = index();
  const other = "e".repeat(40);
  writeMergedPr(d, resolver, { sha: SHA });
  const linked = writeDeployment(d, resolver, { sha: SHA, runId: "linked" });
  dbRun(d, "UPDATE item SET metadata = json_set(metadata, '$.merge_commit_sha', 'gone')");
  // Two of one commit: the first by id counts, as alone.
  writeMergedPr(d, resolver, { number: 602, sha: other });
  writeMergedPr(d, resolver, { number: 601, sha: other });
  const deployments = [
    { id: linked, sha: SHA },
    { id: "deployment:a", sha: other },
    { id: "deployment:b", sha: other },
    { id: "deployment:none", sha: "f".repeat(40) },
    { id: "deployment:no-commit", sha: "" },
  ];
  const found = selectChangesForDeployments(d, deployments, ["github"]);
  expect([...found.keys()].sort()).toEqual(["deployment:a", "deployment:b", linked].sort());
  expect(found.get(linked)?.rule).toBe("graph:deployed+merged_as");
  for (const x of deployments) {
    expect(found.get(x.id) ?? null).toEqual(selectChangeForDeployment(d, x, ["github"]));
  }
  expect(selectChangesForDeployments(d, deployments, []).size).toBe(1);
  expect(selectChangesForDeployments(d, [], ["github"]).size).toBe(0);
});
