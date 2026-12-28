/** Annotated deployments and CI runs as one list, and the three metrics that read it. */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { annotateDeployment } from "../../deployment/annotate.ts";
import type { DeploymentAnnotateInput } from "../../deployment/types.ts";
import { changeFailureRate, deploymentFrequency, leadTimeForChanges } from "../dora.ts";
import type { ServiceConfig } from "../dora-config.ts";
import { computeStatsSeries } from "../stats.ts";
import { baseConfig, freshDb, NOW, ONE_DAY, SINCE } from "../testing/dora.test-helpers.ts";
import { selectDeployments } from "./deploys.ts";

const HOUR = 3_600_000;
const T = NOW - 10 * ONE_DAY;
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

let db: Database;
let seq = 0;
beforeEach(() => {
  db = freshDb();
  seq = 0;
});
afterEach(() => db.close());

/** Without a run id, the same commit in the same environment is one row. */
function annotate(over: Partial<DeploymentAnnotateInput> = {}): string {
  const input: DeploymentAnnotateInput = {
    service: "svc-test",
    provider: "other",
    environment: "prod",
    sha: SHA_A,
    ref: "main",
    status: "success",
    started_at_ms: T,
    ...over,
  };
  return `deployment:${annotateDeployment(db, input, NOW).external_id}`;
}

type RunOver = {
  service?: string;
  externalId?: string;
  at?: number;
  sha?: string | null;
  repo?: string;
  url?: string | null;
  canonicalUrl?: string | null;
};

function ciRun(id: string, over: RunOver = {}): string {
  const at = over.at ?? T;
  const sha = over.sha === undefined ? SHA_A : over.sha;
  const service = over.service ?? "github_actions";
  const repo = over.repo ?? "org/repo";
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, url, canonical_url, modified_at, metadata, synced_at)
     VALUES (?, ?, 'ci_run', ?, 'Deploy', ?, ?, ?, ?, ?)`,
    [
      id,
      service,
      over.externalId ?? `${repo}#run-${id}`,
      over.url ?? null,
      over.canonicalUrl ?? null,
      at,
      JSON.stringify({
        meta_v: 1,
        conclusion: "success",
        ...(service === "jenkins" ? { jobName: repo } : { repo }),
        ...(sha === null ? {} : { head_sha: sha }),
      }),
      at,
    ],
  );
  return id;
}

function pr(mergeSha: string, mergedAt: number): void {
  seq += 1;
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at)
     VALUES (?, 'github', 'pr', ?, 'PR', ?, ?, ?)`,
    [
      `pr-${String(seq)}`,
      `pr-${String(seq)}`,
      mergedAt,
      JSON.stringify({
        repo: "org/repo",
        merged: true,
        merged_at: mergedAt,
        merge_commit_sha: mergeSha,
        labels: [],
      }),
      mergedAt,
    ],
  );
}

function incident(openedAt: number): void {
  seq += 1;
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at)
     VALUES (?, 'pagerduty', 'incident', ?, 'I', ?, ?, ?)`,
    [
      `inc-${String(seq)}`,
      `inc-${String(seq)}`,
      openedAt,
      JSON.stringify({
        status: "triggered",
        pagerduty_service_id: "pd-svc-1",
        opened_at_ms: openedAt,
      }),
      openedAt,
    ],
  );
}

const ids = (cfg: ServiceConfig = baseConfig(), now = NOW, since = SINCE) =>
  selectDeployments(db, cfg, now, since)
    .map((d) => d.id)
    .sort();

const GITLAB = baseConfig({ repos: [{ provider: "gitlab", providerId: "org/repo" }] });
const JENKINS = baseConfig({ repos: [{ provider: "jenkins", providerId: "org/repo" }] });
const NO_PD = baseConfig({ pagerdutyServices: [] });

describe("which CI run an annotation describes", () => {
  test("the run id, even when the commit differs (a run started by hand deploys an older one)", () => {
    ciRun("101", { sha: SHA_B, at: T - 3 * ONE_DAY });
    ciRun("1101", { sha: SHA_B });
    const a = annotate({ provider: "github-actions", run_id: "101" });
    expect(ids()).toEqual(["1101", a].sort());
  });

  test("a GitLab pipeline by its id, or by an address made from the server's own", () => {
    ciRun("p7", { service: "gitlab", externalId: "org/repo#pipeline-7", sha: SHA_B });
    ciRun("p8", {
      service: "gitlab",
      externalId: "org/repo#pipeline-8",
      sha: SHA_B,
      canonicalUrl: "https://gl.example.com/org/repo/-/pipelines/8",
    });
    const byId = annotate({ provider: "gitlab", run_id: "7" });
    const byAddress = annotate({
      workflow_url: "https://gl.example.com/org/repo/-/pipelines/8",
    });
    expect(ids(GITLAB)).toEqual([byAddress, byId].sort());
  });

  test("a run id that is no number, or from a provider whose ids are not known, is not used", () => {
    ciRun("x1", { sha: SHA_B });
    const a = annotate({ provider: "github-actions", run_id: "x1" });
    const b = annotate({ provider: "circleci", run_id: "5", sha: "c".repeat(40) });
    expect(ids()).toEqual(["x1", a, b].sort());
  });

  test("the commit, short or not, of the nearest run at most a day away", () => {
    ciRun("near", { at: T - HOUR });
    ciRun("far", { at: T - 5 * HOUR });
    ciRun("weeks-ago", { at: T - 9 * ONE_DAY });
    const a = annotate({ sha: SHA_A.slice(0, 7) });
    expect(ids()).toEqual(["far", "weeks-ago", a].sort());
  });

  test("the commit names a run of the annotation's own provider, when that is known", () => {
    const both = baseConfig({
      repos: [
        { provider: "gitlab", providerId: "org/repo" },
        { provider: "github", providerId: "org/repo" },
      ],
    });
    ciRun("gl", { service: "gitlab", at: T - HOUR });
    ciRun("gh", { at: T });
    const a = annotate({ provider: "gitlab" });
    expect(ids(both)).toEqual([a, "gh"].sort());
    const other = annotate({ provider: "other", sha: SHA_A.slice(0, 12) });
    expect(ids(both)).toEqual([a, other].sort());
  });

  test("a commit-only annotation does not take the run another one names", () => {
    ciRun("101", { at: T });
    ciRun("102", { at: T + 5 * 60_000 });
    const byCommit = annotate({ started_at_ms: T + 60_000 });
    const exact = annotate({
      provider: "github-actions",
      run_id: "101",
      sha: SHA_B,
      started_at_ms: T + 6 * 60_000,
    });
    expect(ids()).toEqual([byCommit, exact].sort());
  });

  test("only a counted annotation hides a run", () => {
    ciRun("1");
    annotate({ environment: "staging", sha: SHA_A });
    annotate({ provider: "gitlab", run_id: "8", status: "in_progress" });
    annotate({ provider: "gitlab", run_id: "9", status: "cancelled" });
    annotate({ service: "another", provider: "gitlab", run_id: "10" });
    expect(ids()).toEqual(["1"]);
  });

  test("three redeploys with one annotation still count three times", () => {
    for (const n of [0, 1, 2]) ciRun(String(n), { at: T + n * HOUR });
    annotate();
    expect(ids()).toHaveLength(3);
  });

  test("a pair across the edge of the window is one deployment, counted where it finished", () => {
    const now = T + HOUR;
    ciRun("1", { at: T + HOUR - 60_000 });
    const a = annotate({ started_at_ms: T + HOUR - 60_000, finished_at_ms: T + HOUR + 60_000 });
    expect(ids(baseConfig(), now, ONE_DAY)).toEqual([]);
    expect(ids(baseConfig(), now + HOUR, HOUR)).toEqual([a]);
  });

  test("Jenkins runs are left out beside an annotation in the window, not beside one outside it", () => {
    ciRun("j", { service: "jenkins", sha: null });
    const a = annotate({ started_at_ms: T + 2 * HOUR });
    expect(ids(JENKINS)).toEqual([a]);
    expect(ids(JENKINS, T + HOUR, ONE_DAY)).toEqual(["j"]);
  });
});

describe("deployment frequency", () => {
  test("a failed deployment is not a deploy, and only failed ones make it 0", () => {
    annotate({ status: "failure" });
    expect(deploymentFrequency(db, baseConfig(), NOW, SINCE)).toMatchObject({
      value: 0,
      sample: 0,
      gap: "low_sample",
    });
    ciRun("1", { sha: SHA_B });
    expect(deploymentFrequency(db, baseConfig(), NOW, SINCE)).toMatchObject({
      sample: 1,
      gap: "mixed_source",
    });
  });
});

describe("lead time", () => {
  const lead = (cfg = baseConfig()) => leadTimeForChanges(db, cfg, NOW, SINCE);

  test("is measured to the finish of the first successful annotated deployment", () => {
    pr(SHA_A.toUpperCase(), T - HOUR);
    annotate({ status: "failure", provider: "gitlab", run_id: "1" });
    annotate({
      provider: "gitlab",
      run_id: "2",
      sha: SHA_A.slice(0, 8),
      started_at_ms: T,
      finished_at_ms: T + HOUR,
    });
    annotate({ provider: "gitlab", run_id: "3", started_at_ms: T + 5 * HOUR });
    expect(lead()).toMatchObject({ value: 7200, sample: 1, gap: "low_sample" });
  });

  test("a short sha two merges share matches neither; the full sha later still does", () => {
    const one = `abcdef1${"0".repeat(33)}`;
    pr(one, T - HOUR);
    pr(`abcdef1${"1".repeat(33)}`, T - HOUR);
    annotate({ sha: "abcdef1" });
    expect(lead()).toMatchObject({ value: null, gap: "approximate_lead_time" });
    annotate({ sha: one, started_at_ms: T + HOUR });
    expect(lead()).toMatchObject({ value: 7200, sample: 1 });
  });

  test("a short sha that also fits a merge outside the window, a bot's included, matches neither", () => {
    const one = `abcdef1${"0".repeat(33)}`;
    pr(one, T - HOUR);
    pr(`abcdef1${"1".repeat(33)}`, NOW - SINCE - ONE_DAY);
    annotate({ sha: "abcdef1" });
    expect(lead()).toMatchObject({ value: null, gap: "approximate_lead_time" });
    db.run(
      "UPDATE item SET metadata = json_set(metadata, '$.bot_pr', 1), modified_at = ? WHERE id = 'pr-2'",
      [T],
    );
    expect(lead()).toMatchObject({ value: null, gap: "approximate_lead_time" });
    db.run("DELETE FROM item WHERE id = 'pr-2'");
    expect(lead()).toMatchObject({ value: 3600, sample: 1 });
  });

  test("only failed deployments: no deployment data, also where CI cannot be judged", () => {
    annotate({ status: "failure" });
    const circle = baseConfig({ repos: [{ provider: "circleci", providerId: "org/repo" }] });
    expect(lead(circle)).toMatchObject({ value: null, gap: "no_deployment_data" });
  });

  test("says when both sources are in the count", () => {
    pr(SHA_A, T - HOUR);
    annotate();
    ciRun("1", { sha: SHA_B });
    expect(lead()).toMatchObject({ value: 3600, gap: "mixed_source" });
  });
});

describe("change failure rate", () => {
  const rate = (cfg = baseConfig(), now = NOW, since = SINCE) =>
    changeFailureRate(db, cfg, now, since);

  test("counts a failed deployment, and one that failed and had an incident once", () => {
    annotate({ status: "failure" });
    annotate({ sha: SHA_B, started_at_ms: T + 5 * HOUR });
    ciRun("1", { sha: "c".repeat(40), at: T + 9 * HOUR });
    incident(T + 60_000);
    const r = rate();
    expect(r).toMatchObject({ sample: 3, gap: "mixed_source" });
    expect(r.value).toBeCloseTo(1 / 3, 5);
  });

  test("an incident halfway through a rollout belongs to it, also when both began before the window", () => {
    annotate({ started_at_ms: T, finished_at_ms: T + HOUR });
    incident(T + 60_000);
    expect(rate()).toMatchObject({ value: 1, sample: 1 });
    expect(rate(baseConfig(), T + 2 * HOUR, 90 * 60_000)).toMatchObject({ value: 1, sample: 1 });
  });

  test("a long rollout is blamed until the window after it finished, and no later", () => {
    annotate({ started_at_ms: T, finished_at_ms: T + 2 * HOUR });
    incident(T + 3 * HOUR + 1);
    expect(rate()).toMatchObject({ value: 0, sample: 1 });
    incident(T + 2.5 * HOUR);
    expect(rate()).toMatchObject({ value: 1, sample: 1 });
  });

  test("without PagerDuty: a value from annotations, 0 included, none from CI runs alone", () => {
    ciRun("1", { sha: SHA_B });
    expect(rate(NO_PD)).toMatchObject({ value: null, gap: "no_pagerduty_mapping" });
    annotate();
    expect(rate(NO_PD)).toMatchObject({ value: 0, sample: 2, gap: "no_pagerduty_mapping" });
    annotate({ sha: SHA_B, status: "failure", started_at_ms: T + 5 * ONE_DAY + HOUR });
    expect(rate(NO_PD).value).toBeCloseTo(1 / 3, 5);
    const series = computeStatsSeries(db, NO_PD, "change-failure-rate", NOW, SINCE, ONE_DAY);
    expect(series.points.filter((p) => p.value === 1)).toHaveLength(1);
  });
});
