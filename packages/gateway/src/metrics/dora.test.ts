import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { circleciPipelineMetadata } from "../connectors/circleci-sync.ts";
import {
  changeFailureRate,
  computeDoraMetrics,
  deploymentFrequency,
  leadTimeForChanges,
} from "./dora.ts";
import {
  baseConfig,
  freshDb,
  NOW,
  ONE_DAY,
  SINCE,
  setupDoraTests,
} from "./testing/dora.test-helpers.ts";

const fixture = setupDoraTests();
const { resetSeq, insertItem, insertCiRun } = fixture;

function insertDeploymentItem(
  db: Database,
  itemId: string,
  serviceId: string,
  environment: string,
  conclusion: string,
): void {
  db.run(
    `INSERT INTO deployment_items
      (id, provider, nimbus_service_id, environment, sha, ref, started_at_ms, conclusion, created_at)
     VALUES (?, 'github-actions', ?, ?, '', 'main', ?, ?, ?)`,
    [itemId, serviceId, environment, NOW - ONE_DAY, conclusion, NOW],
  );
}

function insertAnnotatedDeploy(
  db: Database,
  serviceId: string,
  environment: string,
  modifiedAt: number,
): string {
  const id = insertItem(db, "github", "deployment", "Deployment", modifiedAt, {});
  insertDeploymentItem(db, id, serviceId, environment, "success");
  return id;
}

// ---------------------------------------------------------------------------
// deploymentFrequency
// ---------------------------------------------------------------------------
describe("deploymentFrequency", () => {
  let db: Database;
  beforeEach(() => {
    db = freshDb();
    resetSeq();
  });
  afterEach(() => {
    db.close();
  });

  test("returns no_repos gap when repos is empty", () => {
    const cfg = baseConfig({ repos: [] });
    const result = deploymentFrequency(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("no_repos");
    expect(result.value).toBeNull();
    expect(result.unit).toBe("deploys_per_day");
    expect(result.sample).toBe(0);
  });

  test("returns no_deployment_data when no annotated and no regex deploys", () => {
    const cfg = baseConfig({ deployEnvironments: [] }); // no annotated
    const result = deploymentFrequency(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("no_deployment_data");
    expect(result.value).toBeNull();
  });

  test("uses annotated deploys (deployment_items) when present", () => {
    const cfg = baseConfig();
    insertAnnotatedDeploy(db, "svc-test", "prod", NOW - ONE_DAY);
    insertAnnotatedDeploy(db, "svc-test", "prod", NOW - 2 * ONE_DAY);
    insertAnnotatedDeploy(db, "svc-test", "prod", NOW - 3 * ONE_DAY);
    const result = deploymentFrequency(db, cfg, NOW, SINCE);
    expect(result.value).not.toBeNull();
    expect(result.sample).toBe(3);
    expect(result.unit).toBe("deploys_per_day");
    expect(result.gap).toBeNull();
  });

  test("annotated path: mixed_source gap when regex deploys also exist", () => {
    const cfg = baseConfig();
    // Insert annotated deploy
    insertAnnotatedDeploy(db, "svc-test", "prod", NOW - ONE_DAY);
    // Insert CI run that matches regex (github_actions service, title matches /^Deploy/)
    insertCiRun(db, "github_actions", "Deploy main", NOW - 2 * ONE_DAY, "org/repo");
    const result = deploymentFrequency(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("mixed_source");
    expect(result.sample).toBe(2); // the CI run is another deployment: nobody annotated it
  });

  test("annotated path: low_sample gap when sample < 3 and no other gap", () => {
    const cfg = baseConfig();
    insertAnnotatedDeploy(db, "svc-test", "prod", NOW - ONE_DAY);
    const result = deploymentFrequency(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("low_sample");
    expect(result.sample).toBe(1);
  });

  test("regex deploy path: computes frequency from ci_run items", () => {
    // No annotated deploys (empty deployEnvironments)
    const cfg = baseConfig({ deployEnvironments: [] });
    // Need 3+ to avoid low_sample
    insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "org/repo");
    insertCiRun(db, "github_actions", "Deploy main", NOW - 2 * ONE_DAY, "org/repo");
    insertCiRun(db, "github_actions", "Deploy main", NOW - 3 * ONE_DAY, "org/repo");
    const result = deploymentFrequency(db, cfg, NOW, SINCE);
    expect(result.sample).toBe(3);
    expect(result.gap).toBeNull();
    expect(result.value).toBeGreaterThan(0);
  });

  test("a CircleCI-only service reports ci_not_evaluable, not no_deployment_data", () => {
    const cfg = baseConfig({
      repos: [{ provider: "circleci", providerId: "gh/org/repo" }],
      deployEnvironments: [],
    });
    // A real CircleCI pipeline: state "created" is a creation state, so conclusion is "unknown".
    fixture.itemSeq += 1;
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at)
       VALUES (?, 'circleci', 'ci_run', 'gh/org/repo/1', 'Deploy main', ?, ?, ?)`,
      [
        `item-${fixture.itemSeq}`,
        NOW - ONE_DAY,
        JSON.stringify(
          circleciPipelineMetadata("org/repo", "gh/org/repo", {
            id: "p1",
            number: 1,
            state: "created",
            vcs: { branch: "main", revision: "r1" },
          }),
        ),
        NOW,
      ],
    );
    const result = deploymentFrequency(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("ci_not_evaluable");
    expect(result.value).toBeNull();
  });

  test("a mixed circleci + github service with no deploys is still no_deployment_data", () => {
    const cfg = baseConfig({
      repos: [
        { provider: "circleci", providerId: "gh/org/repo" },
        { provider: "github", providerId: "org/repo" },
      ],
      deployEnvironments: [],
    });
    const result = deploymentFrequency(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("no_deployment_data");
  });

  test("regex deploy path: low_sample gap when fewer than 3 deploys", () => {
    const cfg = baseConfig({ deployEnvironments: [] });
    insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "org/repo");
    const result = deploymentFrequency(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("low_sample");
  });

  test("regex: filters out ci_runs that don't match workflow pattern", () => {
    const cfg = baseConfig({ deployEnvironments: [] });
    insertCiRun(db, "github_actions", "Build main", NOW - ONE_DAY, "org/repo"); // no match
    const result = deploymentFrequency(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("no_deployment_data");
    expect(result.value).toBeNull();
  });

  test("regex: filters out ci_runs with non-matching repo", () => {
    const cfg = baseConfig({ deployEnvironments: [] });
    insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "other/repo"); // wrong repo
    const result = deploymentFrequency(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("no_deployment_data");
  });

  test("regex: circleci uses externalId match", () => {
    const cfg = baseConfig({
      repos: [{ provider: "circleci", providerId: "org/repo" }],
      deployEnvironments: [],
    });
    // Insert a circleci ci_run with external_id containing the providerId
    fixture.itemSeq += 1;
    const id = `item-${fixture.itemSeq}`;
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at)
       VALUES (?, 'circleci', 'ci_run', 'org/repo/123', 'Deploy main', ?, ?, ?)`,
      [id, NOW - ONE_DAY, JSON.stringify({ conclusion: "success" }), NOW],
    );
    const result = deploymentFrequency(db, cfg, NOW, SINCE);
    // circleci: externalId.includes(providerId) -> should match
    expect(result.sample).toBe(1);
  });

  test("gitlab repo match via 'project' metadata field", () => {
    const cfg = baseConfig({
      repos: [{ provider: "gitlab", providerId: "group/project" }],
      deployEnvironments: [],
    });
    insertItem(db, "gitlab", "ci_run", "Deploy prod", NOW - ONE_DAY, {
      conclusion: "success",
      project: "group/project",
    });
    const result = deploymentFrequency(db, cfg, NOW, SINCE);
    expect(result.sample).toBe(1);
  });

  test("jenkins repo match via 'jobName' metadata field", () => {
    const cfg = baseConfig({
      repos: [{ provider: "jenkins", providerId: "deploy-job" }],
      deployEnvironments: [],
    });
    insertItem(db, "jenkins", "ci_run", "Deploy prod", NOW - ONE_DAY, {
      conclusion: "success",
      jobName: "deploy-job",
    });
    const result = deploymentFrequency(db, cfg, NOW, SINCE);
    expect(result.sample).toBe(1);
  });

  test("bitbucket repo match via 'repo' metadata field", () => {
    const cfg = baseConfig({
      repos: [{ provider: "bitbucket", providerId: "org/repo" }],
      deployEnvironments: [],
    });
    insertItem(db, "bitbucket", "ci_run", "Deploy prod", NOW - ONE_DAY, {
      conclusion: "success",
      repo: "org/repo",
    });
    const result = deploymentFrequency(db, cfg, NOW, SINCE);
    expect(result.sample).toBe(1);
  });

  test("null metadata ci_run is excluded (repoLikeMatchesUrn returns false for null)", () => {
    const cfg = baseConfig({ deployEnvironments: [] });
    fixture.itemSeq += 1;
    const id = `item-${fixture.itemSeq}`;
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at)
       VALUES (?, 'github_actions', 'ci_run', ?, 'Deploy main', ?, NULL, ?)`,
      [id, `ext-${fixture.itemSeq}`, NOW - ONE_DAY, NOW],
    );
    const result = deploymentFrequency(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("no_deployment_data");
  });

  test("ci_run with failed conclusion is excluded", () => {
    const cfg = baseConfig({ deployEnvironments: [] });
    insertItem(db, "github_actions", "ci_run", "Deploy main", NOW - ONE_DAY, {
      conclusion: "failure",
      repo: "org/repo",
    });
    const result = deploymentFrequency(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("no_deployment_data");
  });
});

describe("ci_not_evaluable across all three deploy-dependent metrics", () => {
  let db: Database;
  beforeEach(() => {
    db = freshDb();
    resetSeq();
  });
  afterEach(() => {
    db.close();
  });

  const circleOnly = () =>
    baseConfig({
      repos: [{ provider: "circleci", providerId: "gh/org/repo" }],
      deployEnvironments: [],
    });
  const mixed = () =>
    baseConfig({
      repos: [
        { provider: "circleci", providerId: "gh/org/repo" },
        { provider: "github", providerId: "org/repo" },
      ],
      deployEnvironments: [],
    });

  test("CircleCI-only: lead time and change failure rate report ci_not_evaluable", () => {
    expect(leadTimeForChanges(db, circleOnly(), NOW, SINCE).gap).toBe("ci_not_evaluable");
    expect(changeFailureRate(db, circleOnly(), NOW, SINCE).gap).toBe("ci_not_evaluable");
  });

  test("github + circleci with no deploys keeps no_deployment_data for them", () => {
    expect(leadTimeForChanges(db, mixed(), NOW, SINCE).gap).toBe("no_deployment_data");
    expect(changeFailureRate(db, mixed(), NOW, SINCE).gap).toBe("no_deployment_data");
  });

  test("ci_not_evaluable wins over low_sample when deploys are found but a provider is blind", () => {
    insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "org/repo");
    const result = deploymentFrequency(db, mixed(), NOW, SINCE);
    expect(result.sample).toBe(1); // would be low_sample if the provider were evaluable
    expect(result.gap).toBe("ci_not_evaluable");
  });
});

// ---------------------------------------------------------------------------
// computeDoraMetrics
// ---------------------------------------------------------------------------
describe("computeDoraMetrics", () => {
  let db: Database;
  beforeEach(() => {
    db = freshDb();
    resetSeq();
  });
  afterEach(() => {
    db.close();
  });

  test("returns all four metrics with correct service/since_ms/computed_at shape", () => {
    const cfg = baseConfig({ repos: [], pagerdutyServices: [] });
    const result = computeDoraMetrics(db, cfg, NOW, SINCE);
    expect(result.service).toBe("svc-test");
    expect(result.since_ms).toBe(SINCE);
    expect(result.computed_at).toBe(new Date(NOW).toISOString());
    expect(result.metrics.deployment_frequency.unit).toBe("deploys_per_day");
    expect(result.metrics.lead_time_for_changes.unit).toBe("seconds_median");
    expect(result.metrics.change_failure_rate.unit).toBe("ratio");
    expect(result.metrics.mttr.unit).toBe("seconds_median");
  });

  test("all gaps are no_repos/no_pagerduty when no repos and no pd config", () => {
    const cfg = baseConfig({ repos: [], pagerdutyServices: [] });
    const result = computeDoraMetrics(db, cfg, NOW, SINCE);
    expect(result.metrics.deployment_frequency.gap).toBe("no_repos");
    expect(result.metrics.lead_time_for_changes.gap).toBe("no_repos");
    expect(result.metrics.change_failure_rate.gap).toBe("no_repos");
    expect(result.metrics.mttr.gap).toBe("no_pagerduty_mapping");
  });
});
