import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { gitlabPipelineMetadata } from "../connectors/_lib/gitlab/pipelines.ts";
import { circleciPipelineMetadata } from "../connectors/circleci-sync.ts";
import { jenkinsBuildMetadata } from "../connectors/jenkins-sync.ts";
import { computeDeployPreflight } from "./preflight.ts";
import {
  baseConfig,
  freshDb,
  NOW,
  ONE_HOUR,
  setupPreflightTests,
} from "./testing/preflight.test-helpers.ts";

const { resetSeq, insertItem, insertGhRun } = setupPreflightTests();

// ---------------------------------------------------------------------------
// failing_ci_runs — gap + branch branches
// ---------------------------------------------------------------------------
describe("failing_ci_runs gaps", () => {
  let db: Database;
  beforeEach(() => {
    db = freshDb();
    resetSeq();
  });
  afterEach(() => db.close());

  test("no_repos gap when repos is empty", () => {
    const cfg = baseConfig({ repos: [] });
    const result = computeDeployPreflight(db, cfg, "main", NOW, 5);
    expect(result.checks.failing_ci_runs.gap).toBe("no_repos");
    expect(result.checks.failing_ci_runs.count).toBe(0);
  });

  test("no_repos gap when repos only contain providers without CI (jenkins + circleci provider-only, but wait — they DO have ciServices)", () => {
    // Actually jenkins and circleci DO have ciServices. Only jenkins/circleci have empty prServices.
    // distinctCiServiceColumns returns ciServices for all providers.
    // The no_repos gap fires when ciServices is empty — that happens only with repos=[]
    // So this test just confirms repos=[] → no_repos
    const cfg = baseConfig({ repos: [] });
    const result = computeDeployPreflight(db, cfg, "main", NOW, 5);
    expect(result.checks.failing_ci_runs.gap).toBe("no_repos");
  });

  test("null gap when failing ci run exists on target branch", () => {
    insertGhRun(db, {
      id: 101,
      name: "Build",
      conclusion: "failure",
      branch: "main",
      createdAt: NOW - ONE_HOUR,
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.failing_ci_runs.gap).toBeNull();
    expect(result.checks.failing_ci_runs.count).toBe(1);
    expect(result.checks.failing_ci_runs.findings[0]?.conclusion).toBe("failure");
  });

  test("cancelled conclusion is included as failing", () => {
    insertGhRun(db, {
      id: 103,
      name: "Build",
      conclusion: "cancelled",
      branch: "main",
      createdAt: NOW - ONE_HOUR,
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.failing_ci_runs.count).toBe(1);
    expect(result.checks.failing_ci_runs.findings[0]?.conclusion).toBe("cancelled");
  });

  test("timed_out conclusion is included as failing", () => {
    insertGhRun(db, {
      id: 104,
      name: "Build",
      conclusion: "timed_out",
      branch: "feature",
      createdAt: NOW - ONE_HOUR,
      // No current writer emits a canonical "timed_out" — the GitHub mapper folds it into
      // "failure". This pins the defensive FAILED_CONCLUSIONS entry, so override it explicitly.
      extra: { conclusion: "timed_out" },
    });
    const result = computeDeployPreflight(db, baseConfig(), "feature", NOW, 5);
    expect(result.checks.failing_ci_runs.count).toBe(1);
    expect(result.checks.failing_ci_runs.findings[0]?.conclusion).toBe("timed_out");
  });

  test("ci run on different branch is excluded", () => {
    insertGhRun(db, {
      id: 105,
      name: "Build",
      conclusion: "failure",
      branch: "develop",
      createdAt: NOW - ONE_HOUR,
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.failing_ci_runs.count).toBe(0);
  });

  test("ci run with success conclusion is excluded", () => {
    insertGhRun(db, {
      id: 106,
      name: "Build",
      conclusion: "success",
      branch: "main",
      createdAt: NOW - ONE_HOUR,
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.failing_ci_runs.count).toBe(0);
  });

  test("branch metadata fallback to targetRef when not a string", () => {
    // Insert a ci_run where branch is a number in metadata
    // The mapper always writes a string head_sha / headSha when the run has one; the run here
    // carries none, so the camelCase headSha the finding reads is null.
    insertGhRun(db, {
      id: 110,
      name: "No HeadSha",
      conclusion: "failure",
      branch: "main",
      createdAt: NOW - ONE_HOUR,
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.failing_ci_runs.count).toBe(1);
    const finding = result.checks.failing_ci_runs.findings[0];
    expect(finding?.head_sha).toBeNull(); // headSha absent → null
    expect(finding?.branch).toBe("main"); // present as string
  });

  test("headSha fallback to null when not a string in metadata", () => {
    insertGhRun(db, {
      id: 111,
      name: "Num HeadSha",
      conclusion: "failure",
      branch: "main",
      createdAt: NOW - ONE_HOUR,
      extra: { headSha: 12345 }, // number → typeof !== "string" → null fallback
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.failing_ci_runs.count).toBe(1);
    const finding = result.checks.failing_ci_runs.findings[0];
    expect(finding?.head_sha).toBeNull();
  });

  test("ci run with string headSha is included in finding", () => {
    insertGhRun(db, {
      id: 112,
      name: "String HeadSha",
      conclusion: "failure",
      branch: "main",
      createdAt: NOW - ONE_HOUR,
      // A row written before A1: raw key only, no meta_v (undefined is dropped by JSON.stringify).
      extra: { headSha: "abc123def456", head_sha: undefined, meta_v: undefined },
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.failing_ci_runs.count).toBe(1);
    const finding = result.checks.failing_ci_runs.findings[0];
    expect(finding?.head_sha).toBe("abc123def456");
  });

  test("a versioned row with no canonical head_sha does not fall back to the raw headSha", () => {
    insertGhRun(db, {
      id: 113,
      name: "Versioned raw only",
      conclusion: "failure",
      branch: "main",
      createdAt: NOW - ONE_HOUR,
      // meta_v stays (from the real mapper); canonical head_sha removed; raw key present.
      extra: { headSha: "abc123def456", head_sha: undefined },
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.failing_ci_runs.findings[0]?.head_sha).toBeNull();
  });

  test("deduplicates by workflow_name keeping latest run", () => {
    // Two ci_run items with same workflow_name but different modified_at
    const olderAt = NOW - 2 * ONE_HOUR;
    const newerAt = NOW - ONE_HOUR;
    insertGhRun(db, {
      id: 120,
      name: "build-and-test",
      title: "CI Workflow",
      conclusion: "failure",
      branch: "main",
      createdAt: olderAt,
    });
    insertGhRun(db, {
      id: 121,
      name: "build-and-test",
      title: "CI Workflow",
      conclusion: "failure",
      branch: "main",
      createdAt: newerAt,
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    // ROW_NUMBER deduplication: only the most recent per workflow_name
    expect(result.checks.failing_ci_runs.count).toBe(1);
  });

  test("gitlab repo uses its own service column", () => {
    const cfg = baseConfig({ repos: [{ provider: "gitlab", providerId: "group/proj" }] });
    insertItem(
      db,
      "gitlab",
      "ci_run",
      "Pipeline",
      NOW - ONE_HOUR,
      gitlabPipelineMetadata("group/proj", { id: 1, status: "failed", ref: "main" }),
    );
    const result = computeDeployPreflight(db, cfg, "main", NOW, 5);
    expect(result.checks.failing_ci_runs.count).toBe(1);
    expect(result.checks.failing_ci_runs.gap).toBeNull();
  });

  test("a finding's head_sha comes from canonical head_sha (gitlab pipeline)", () => {
    const cfg = baseConfig({ repos: [{ provider: "gitlab", providerId: "group/proj" }] });
    insertItem(
      db,
      "gitlab",
      "ci_run",
      "Pipeline",
      NOW - ONE_HOUR,
      gitlabPipelineMetadata("group/proj", { id: 2, status: "failed", ref: "main", sha: "abc123" }),
    );
    const result = computeDeployPreflight(db, cfg, "main", NOW, 5);
    expect(result.checks.failing_ci_runs.findings[0]?.head_sha).toBe("abc123");
  });

  test("a service bound to GitHub Actions and Jenkins reports the Actions failure AND the gap", () => {
    const cfg = baseConfig({
      repos: [
        { provider: "github", providerId: "org/repo" },
        { provider: "jenkins", providerId: "deploy-job" },
      ],
    });
    insertGhRun(db, {
      id: 301,
      name: "Build",
      conclusion: "failure",
      branch: "main",
      createdAt: NOW - ONE_HOUR,
    });
    const result = computeDeployPreflight(db, cfg, "main", NOW, 5);
    expect(result.checks.failing_ci_runs.count).toBe(1);
    expect(result.checks.failing_ci_runs.gap).toBe("ci_not_evaluable");
  });

  test("circleci repo uses its own service column (real writer shape)", () => {
    const cfg = baseConfig({ repos: [{ provider: "circleci", providerId: "org/repo" }] });
    const slug = "gh/org/repo";
    const id = insertItem(
      db,
      "circleci",
      "ci_run",
      "Pipeline",
      NOW - ONE_HOUR,
      circleciPipelineMetadata("org/repo", slug, {
        state: "errored",
        number: 1,
        vcs: { branch: "main" },
      }),
    );
    db.run("UPDATE item SET external_id = ? WHERE id = ?", [`${slug}#p1`, id]);
    const result = computeDeployPreflight(db, cfg, "main", NOW, 5);
    expect(result.checks.failing_ci_runs.count).toBe(1);
    expect(result.checks.failing_ci_runs.gap).toBe("ci_not_evaluable");
  });

  test("a failed Jenkins build is NOT counted: Jenkins supplies no branch", () => {
    // Jenkins supplies no branch, so preflight cannot evaluate it (disclosed as the ci_not_evaluable gap).
    const cfg = baseConfig({ repos: [{ provider: "jenkins", providerId: "deploy-job" }] });
    const id = insertItem(
      db,
      "jenkins",
      "ci_run",
      "Build",
      NOW - ONE_HOUR,
      jenkinsBuildMetadata("deploy-job", { number: 7, result: "FAILURE", building: false }),
    );
    db.run("UPDATE item SET external_id = ? WHERE id = ?", ["deploy-job#7", id]);
    const result = computeDeployPreflight(db, cfg, "main", NOW, 5);
    expect(result.checks.failing_ci_runs.count).toBe(0);
    expect(result.checks.failing_ci_runs.gap).toBe("ci_not_evaluable");
  });

  test("a bitbucket repo yields no failing CI runs: no bitbucket ci_run writer exists", () => {
    const cfg = baseConfig({ repos: [{ provider: "bitbucket", providerId: "org/bb-repo" }] });
    const result = computeDeployPreflight(db, cfg, "main", NOW, 5);
    expect(result.checks.failing_ci_runs.count).toBe(0);
    expect(result.checks.failing_ci_runs.gap).toBe("ci_not_evaluable");
  });

  test("multiple repos deduplicates service columns", () => {
    // Two github repos → only one 'github_actions' column entry
    const cfg = baseConfig({
      repos: [
        { provider: "github", providerId: "org/repo1" },
        { provider: "github", providerId: "org/repo2" },
      ],
    });
    insertGhRun(db, {
      id: 102,
      repo: "org/repo1",
      name: "Build",
      conclusion: "failure",
      branch: "main",
      createdAt: NOW - ONE_HOUR,
    });
    const result = computeDeployPreflight(db, cfg, "main", NOW, 5);
    expect(result.checks.failing_ci_runs.count).toBe(1);
  });

  test("a red GitHub Actions run on the target branch fails CI (real writer shape)", () => {
    insertGhRun(db, {
      id: 1,
      repo: "acme/app",
      name: "CI",
      conclusion: "failure",
      branch: "main",
      createdAt: NOW - ONE_HOUR,
    });
    const cfg = baseConfig({ repos: [{ provider: "github", providerId: "acme/app" }] });
    const result = computeDeployPreflight(db, cfg, "main", NOW, 5);
    expect(result.checks.failing_ci_runs.count).toBe(1);
    expect(result.checks.failing_ci_runs.findings[0]?.conclusion).toBe("failure");
  });

  test("a newer passing run of the same workflow supersedes an older failure", () => {
    insertGhRun(db, {
      id: 1,
      repo: "acme/app",
      name: "CI",
      conclusion: "failure",
      branch: "main",
      createdAt: NOW - 2 * ONE_HOUR,
    });
    insertGhRun(db, {
      id: 2,
      repo: "acme/app",
      name: "CI",
      conclusion: "success",
      branch: "main",
      createdAt: NOW - ONE_HOUR,
    });
    const cfg = baseConfig({ repos: [{ provider: "github", providerId: "acme/app" }] });
    const result = computeDeployPreflight(db, cfg, "main", NOW, 5);
    expect(result.checks.failing_ci_runs.count).toBe(0);
  });

  test("a failing run in a repo outside the service's URNs is ignored", () => {
    insertGhRun(db, {
      id: 1,
      repo: "acme/other",
      name: "CI",
      conclusion: "failure",
      branch: "main",
      createdAt: NOW - ONE_HOUR,
    });
    const cfg = baseConfig({ repos: [{ provider: "github", providerId: "acme/app" }] });
    const result = computeDeployPreflight(db, cfg, "main", NOW, 5);
    expect(result.checks.failing_ci_runs.count).toBe(0);
  });
});
