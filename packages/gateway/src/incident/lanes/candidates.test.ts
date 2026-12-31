import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
import { writeSentryIssue } from "../__fixtures__/trigger-writers.ts";
import type { ChangeCandidate } from "../incident-record-types.ts";
import { candidatesOf } from "./candidates.ts";

const MIN = 60_000;
const OPEN = T0 + HOUR;
const PAY = "payment-service";
const own = serviceConfig({ dependsOn: ["ledger"] });
const ledger = serviceConfig({
  serviceId: "ledger",
  repos: [{ provider: "github", providerId: "acme/ledger" }],
  deployEnvironments: ["live"],
  sentryProjects: ["ledger-api"],
});
const bare = serviceConfig({ serviceId: "bare", repos: [], deployEnvironments: [] });
const configs = configMap(own, ledger, bare);
const resolver = resolverFor(own, ledger, bare);

let db: Database;
beforeEach(() => {
  db = createMemoryIndexDb();
});
afterEach(() => db.close());

const lane = (over: { cfg?: typeof own; triggerItemId?: string } = {}) =>
  candidatesOf(db, { cfg: own, configs, triggerItemId: "pagerduty:x", openedAtMs: OPEN, ...over });
const ids = (group: ChangeCandidate["group"]): string[] =>
  lane()
    .list.items.filter((c) => c.group === group)
    .map((c) => c.deployment.id);
const codes = (id: string): string[] =>
  lane()
    .list.items.find((c) => c.deployment.id === id)
    ?.reasons.map((r) => r.code) ?? [];
const details = (over: Parameters<typeof lane>[0] = {}): string =>
  lane(over)
    .gaps.map((g) => g.detail)
    .join("\n");

/** Minutes are counted from an hour before the alert, the edge of the window. */
const deploy = (minute: number, over: Parameters<typeof writeDeployment>[2] = {}): string =>
  writeDeployment(db, resolver, {
    startedAtMs: T0 + minute * MIN,
    runId: `${over.service ?? PAY}-${String(minute)}`,
    sha: String(minute).replace("-", "d").padStart(40, "c"),
    ...over,
  });
const deployLedger = (minute: number, over: Parameters<typeof writeDeployment>[2] = {}): string =>
  deploy(minute, { service: "ledger", environment: "live", ...over });
const error = (minute: number, project = "payments-api"): string =>
  writeSentryIssue(db, {
    id: `${project}-${String(minute)}`,
    project,
    firstSeenMs: T0 + minute * MIN,
  });

const failed = (id: string): string => {
  db.run("UPDATE deployment_items SET conclusion = 'failure' WHERE id = ?", [id]);
  return id;
};

describe("which deployments are listed", () => {
  test("the service's own ones and its dependency's, each newest first", () => {
    const [a, b] = [deploy(10), deploy(20)];
    const [x, y] = [deployLedger(15), deployLedger(25)];
    expect(ids("own")).toEqual([b, a]);
    expect(ids("dependency")).toEqual([y, x]);
    expect(lane().list.items[0]).toMatchObject({
      group: "own",
      service: PAY,
      deployment: { id: b, minutesBeforeOpen: 40, environment: "prod" },
      runIdKnown: true,
    });
    expect(lane().list).toMatchObject({ ownTotal: 2, dependencyTotal: 2 });
  });

  test("five of each at most, and the rest counted: many of a dependency leave the one own alone", () => {
    const one = deploy(1);
    const many = [10, 11, 12, 13, 14, 15, 16].map((m) => deployLedger(m));
    expect(ids("own")).toEqual([one]);
    expect(ids("dependency")).toEqual(many.slice(2).reverse());
    expect(lane().list).toMatchObject({ ownTotal: 1, dependencyTotal: 7 });
  });

  test("of two dependencies the newest five together", () => {
    const search = serviceConfig({ serviceId: "search", repos: [] });
    const cfg = serviceConfig({ dependsOn: ["ledger", "search"] });
    const a = [1, 3, 5].map((m) => deployLedger(m));
    const b = [2, 4, 6].map((m) => deploy(m, { service: "search" }));
    const { list } = candidatesOf(db, {
      cfg,
      configs: configMap(cfg, ledger, search),
      triggerItemId: "x",
      openedAtMs: OPEN,
    });
    expect(list.items.map((c) => c.deployment.id)).toEqual([
      b[2],
      a[2],
      b[1],
      a[1],
      b[0],
    ] as string[]);
    expect(list.dependencyTotal).toBe(6);
  });

  test("the edge of the window is in it, the moment of the alert is not", () => {
    const edge = deploy(0);
    deploy(-1);
    deploy(60);
    expect(ids("own")).toEqual([edge]);
  });

  test("a dependency's deployment is listed when the service has none of its own", () => {
    const x = deployLedger(5);
    expect(ids("own")).toEqual([]);
    expect(ids("dependency")).toEqual([x]);
  });

  test("a dependency has its own environments", () => {
    deployLedger(5, { environment: "prod" });
    expect(ids("dependency")).toEqual([]);
  });

  test("a service that names itself, or a dependency twice, lists nothing twice", () => {
    deploy(5);
    deployLedger(6);
    const cfg = serviceConfig({ dependsOn: [PAY, "ledger", "ledger"] });
    expect(lane({ cfg }).list).toMatchObject({ ownTotal: 1, dependencyTotal: 1 });
    expect(lane({ cfg }).list.items).toHaveLength(2);
  });

  test("a dependency that cannot be read is said, not passed over", () => {
    const cfg = serviceConfig({ dependsOn: ["nobody", "bare"] });
    expect(details({ cfg })).toContain("`nobody`, which is not configured");
    expect(details({ cfg })).toContain("`bare`, which has no `deploy_environments`");
    expect(lane().gaps).toEqual([]);
  });
});

describe("what stands behind each", () => {
  test("its pull request and its CI run, also for one that is not the last", () => {
    const first = deploy(5, { sha: SHA, runId: "7412" });
    deploy(20);
    const pr = writeMergedPr(db, resolver);
    const run = writeCiRun(db, resolver, { conclusion: "failure" });
    const [last, earlier] = lane().list.items;
    expect(last).toMatchObject({ pr: null, ci: null });
    expect(earlier).toMatchObject({ deployment: { id: first }, pr: { id: pr }, ci: { id: run } });
    expect(codes(first)).toEqual(["earlier_in_window", "ci_run_failed"]);
  });

  test("a deployment reported without its run is marked, and what that hides is said", () => {
    const id = deploy(5, { runId: null });
    expect(lane().list.items).toMatchObject([{ deployment: { id }, runIdKnown: false }]);
    expect(details()).toContain("1 of these deployments was reported without a run id");
    deployLedger(6, { runId: null });
    expect(details()).toContain("2 of these deployments were reported without a run id");
  });
});

describe("the reasons", () => {
  test("the last one of each service, and both of two at the same time", () => {
    const ids = [deploy(5), deploy(20), deploy(20, { runId: "twin" }), deployLedger(10)];
    expect(ids.map((id) => codes(id)[0])).toEqual([
      "earlier_in_window",
      "last_before_alert",
      "last_before_alert",
      "last_before_alert",
    ]);
  });

  test("the same commit as before, also when that one is outside the window", () => {
    deploy(-500, { sha: SHA });
    const again = deploy(5, { sha: SHA });
    expect(codes(again)).toContain("same_commit_as_before");
  });

  test("the same commit as one that failed is no reason: it goes live for the first time", () => {
    failed(deploy(-500, { sha: SHA }));
    const first = deploy(5, { sha: SHA });
    expect(codes(first)).not.toContain("same_commit_as_before");
  });

  test("two parts of one rollout are compared with what was there before it", () => {
    deploy(-500, { sha: "d".repeat(40) });
    const parts = [deploy(5, { sha: SHA }), deploy(6, { sha: SHA }), deploy(14, { sha: SHA })];
    for (const id of parts) expect(codes(id)).not.toContain("same_commit_as_before");
    expect(codes(deploy(30, { sha: SHA }))).toContain("same_commit_as_before");
  });

  test("the same commit in another environment is no reason", () => {
    deploy(4, { sha: SHA, environment: "staging" });
    const first = deploy(5, { sha: SHA });
    expect(codes(first)).not.toContain("same_commit_as_before");
  });

  test("new errors belong to the deployment they began after, up to the next one of that service", () => {
    const [a, b] = [deploy(10), deploy(30)];
    // Between the two own ones; it ends nothing there.
    const x = deployLedger(20);
    const [early, late] = [error(25), error(40)];
    error(5);
    error(61);
    const other = error(45, "ledger-api");
    const found = lane().list.items.map((c) => [
      c.deployment.id,
      c.reasons.flatMap((r) =>
        r.code === "new_errors_after_start" ? r.errors.map((e) => e.id) : [],
      ),
    ]);
    expect(found).toEqual([
      [b, [late]],
      [a, [early]],
      [x, [other]],
    ]);
  });

  test("a deployment that failed ends nothing: the errors after it are listed under both", () => {
    const [a, b] = [deploy(10), failed(deploy(30))];
    error(40);
    for (const id of [a, b]) expect(codes(id)).toContain("new_errors_after_start");
    expect(codes(a)).toContain("earlier_in_window");
  });

  test("the alert itself is no new error, and three are named of all that began", () => {
    const id = deploy(10);
    const all = [11, 12, 13, 14, 15].map((m) => error(m));
    const [first] = all as [string];
    const reason = lane({ triggerItemId: first }).list.items[0]?.reasons[1];
    expect(reason).toMatchObject({ code: "new_errors_after_start", total: 4 });
    expect(reason).toMatchObject({ errors: all.slice(1, 4).map((e) => ({ id: e })) });
    expect(codes(id)).toContain("new_errors_after_start");
  });

  test("two at the same time share their errors", () => {
    const ids = [deploy(20), deploy(20, { runId: "twin" })];
    error(25);
    for (const id of ids) expect(codes(id)).toContain("new_errors_after_start");
  });

  test("damaged metadata of an error or a pull request costs only that fact", () => {
    const id = deploy(5, { sha: SHA });
    writeMergedPr(db, resolver);
    error(6);
    db.run("UPDATE item SET metadata = '{broken' WHERE type IN ('error_issue', 'pr')");
    expect(codes(id)).toEqual(["last_before_alert"]);
  });
});
