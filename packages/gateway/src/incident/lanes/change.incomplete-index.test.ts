import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../../connectors/connector-sync-test-helpers.ts";
import { dbRun } from "../../db/write.ts";
import {
  HOUR,
  resolverFor,
  serviceConfig,
  T0,
  writeCiRun,
  writeDeployment,
  writeMergedPr,
} from "../__fixtures__/index-writers.ts";
import { changeLane, triggerEntityTypeOf } from "./change.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

const cfg = serviceConfig();
const resolver = resolverFor(cfg);

/** A deployment with its pull request and CI run, all linked in the graph. */
function linkedDeployment(): Database {
  const d = createMemoryIndexDb();
  dbs.push(d);
  writeDeployment(d, resolver);
  writeMergedPr(d, resolver);
  writeCiRun(d, resolver);
  return d;
}

function laneOf(d: Database) {
  return changeLane(d, {
    cfg,
    triggerItemId: "pagerduty:x",
    triggerService: "pagerduty",
    openedAtMs: T0 + HOUR / 2,
  });
}

describe("lane 2, change, over an index that is not complete", () => {
  test("a link to an item the index no longer holds is passed over", () => {
    const d = linkedDeployment();
    dbRun(d, "PRAGMA foreign_keys = OFF");
    dbRun(d, "DELETE FROM item WHERE type IN ('pr', 'ci_run')");
    const r = laneOf(d);
    expect(r.lane.deployment).not.toBeNull();
    expect(r.lane.pr).toBeNull();
    expect(r.lane.ci).toBeNull();
  });

  test("missing or unreadable metadata gives unknown values, never a guess", () => {
    const d = linkedDeployment();
    dbRun(d, "UPDATE item SET metadata = '{}' WHERE type = 'ci_run'");
    dbRun(d, "UPDATE item SET metadata = '[1,2]' WHERE type = 'pr'");
    const r = laneOf(d);
    expect(r.lane.pr).toMatchObject({
      rule: "graph:deployed+merged_as",
      mergedAtMs: null,
      additions: null,
      deletions: null,
      changedFiles: null,
    });
    expect(r.lane.ci).toMatchObject({ rule: "graph:built_by", conclusion: null });
  });

  test("both routes to the pull request and the CI run give the same facts", () => {
    const d = linkedDeployment();
    dbRun(d, "UPDATE item SET title = 'Two' || char(10) || 'lines' WHERE type IN ('pr', 'ci_run')");
    dbRun(
      d,
      "UPDATE deployment_items SET ci_run_external_id = 'github_actions:acme/payment-service#run-7412'",
    );
    const graph = laneOf(d).lane;
    dbRun(d, "DELETE FROM graph_relation WHERE type IN ('deployed','built_by','merged_as')");
    const sql = laneOf(d).lane;
    expect(graph.pr).not.toBeNull();
    expect(graph.ci).not.toBeNull();
    expect([sql.pr?.rule, sql.ci?.rule]).toEqual(["merge_commit_sha", "ci_run_external_id"]);
    // `rule` names the route; everything else must agree.
    expect<unknown>({ ...sql.pr, rule: "" }).toEqual({ ...graph.pr, rule: "" });
    expect<unknown>({ ...sql.ci, rule: "" }).toEqual({ ...graph.ci, rule: "" });
  });

  test("a deployment with no recorded commit says so, whatever the forge", () => {
    const d = linkedDeployment();
    dbRun(d, "DELETE FROM graph_relation WHERE type IN ('deployed','built_by','merged_as')");
    dbRun(d, "UPDATE deployment_items SET sha = ''");
    const r = laneOf(d);
    expect(r.lane.pr).toBeNull();
    expect(r.gaps.map((g) => g.detail)).toContain(
      "No deployed commit is recorded for this deployment.",
    );
  });
});

test("each trigger service maps to the graph entity its connector writes", () => {
  const services = ["pagerduty", "jira", "sentry", "great_expectations", "prometheus"];
  expect(services.map(triggerEntityTypeOf)).toEqual([
    "incident",
    "alert",
    "error_issue",
    "data_quality_test",
    "alert",
  ]);
});
