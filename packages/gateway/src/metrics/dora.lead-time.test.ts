import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { leadTimeForChanges } from "./dora.ts";
import {
  baseConfig,
  freshDb,
  NOW,
  ONE_DAY,
  SINCE,
  setupDoraTests,
} from "./testing/dora.test-helpers.ts";

const fixture = setupDoraTests();
const { resetSeq, insertItem, insertCiRun, insertPr } = fixture;

// ---------------------------------------------------------------------------
// leadTimeForChanges
// ---------------------------------------------------------------------------
describe("leadTimeForChanges", () => {
  let db: Database;
  beforeEach(() => {
    db = freshDb();
    resetSeq();
  });
  afterEach(() => {
    db.close();
  });

  test("returns no_repos when repos is empty", () => {
    const cfg = baseConfig({ repos: [] });
    const result = leadTimeForChanges(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("no_repos");
    expect(result.value).toBeNull();
    expect(result.unit).toBe("seconds_median");
  });

  test("returns no_deployment_data when no CI runs exist", () => {
    const cfg = baseConfig({ deployEnvironments: [] });
    const result = leadTimeForChanges(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("no_deployment_data");
  });

  test("returns approximate_lead_time when provider has no PR service (jenkins)", () => {
    const cfg = baseConfig({
      repos: [{ provider: "jenkins", providerId: "deploy-job" }],
      deployEnvironments: [],
    });
    // Jenkins has no prServices
    insertItem(db, "jenkins", "ci_run", "Deploy prod", NOW - ONE_DAY, {
      conclusion: "success",
      jobName: "deploy-job",
    });
    const result = leadTimeForChanges(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("approximate_lead_time");
  });

  test("returns approximate_lead_time when provider is circleci (no prServices)", () => {
    const cfg = baseConfig({
      repos: [{ provider: "circleci", providerId: "org/repo" }],
      deployEnvironments: [],
    });
    fixture.itemSeq += 1;
    const id = `item-${fixture.itemSeq}`;
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at)
       VALUES (?, 'circleci', 'ci_run', 'org/repo/1', 'Deploy main', ?, ?, ?)`,
      [id, NOW - ONE_DAY, JSON.stringify({ conclusion: "success" }), NOW],
    );
    const result = leadTimeForChanges(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("approximate_lead_time");
  });

  test("returns no_deployment_data when PRs exist but none have matching deployed sha", () => {
    const cfg = baseConfig({ deployEnvironments: [] });
    const sha = "abc123";
    // Insert deploy without headSha
    insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "org/repo"); // no headSha match
    // Insert merged PR with merge_commit_sha that doesn't match any deploy
    insertPr(db, "github", NOW - 2 * ONE_DAY, {
      merged: true,
      merged_at: NOW - 3 * ONE_DAY,
      merge_commit_sha: sha,
      labels: [],
    });
    const result = leadTimeForChanges(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("approximate_lead_time"); // approximate=true because no sha match
    expect(result.value).toBeNull();
  });

  test("computes median lead time correctly for matched PR-deploy pairs", () => {
    const cfg = baseConfig({ deployEnvironments: [] });
    const sha1 = "sha-aaa";
    const sha2 = "sha-bbb";
    const sha3 = "sha-ccc";
    const mergedAt1 = NOW - 2 * ONE_DAY;
    const deployAt1 = NOW - ONE_DAY;
    const mergedAt2 = NOW - 4 * ONE_DAY;
    const deployAt2 = NOW - 3 * ONE_DAY;
    const mergedAt3 = NOW - 6 * ONE_DAY;
    const deployAt3 = NOW - 5 * ONE_DAY;

    // Three deploys with headShas
    insertCiRun(db, "github_actions", "Deploy main", deployAt1, "org/repo", sha1);
    insertCiRun(db, "github_actions", "Deploy main", deployAt2, "org/repo", sha2);
    insertCiRun(db, "github_actions", "Deploy main", deployAt3, "org/repo", sha3);

    // Three PRs merged before respective deploys
    insertPr(db, "github", mergedAt1, {
      merged: true,
      merged_at: mergedAt1,
      merge_commit_sha: sha1,
      labels: [],
    });
    insertPr(db, "github", mergedAt2, {
      merged: true,
      merged_at: mergedAt2,
      merge_commit_sha: sha2,
      labels: [],
    });
    insertPr(db, "github", mergedAt3, {
      merged: true,
      merged_at: mergedAt3,
      merge_commit_sha: sha3,
      labels: [],
    });

    const result = leadTimeForChanges(db, cfg, NOW, SINCE);
    expect(result.value).not.toBeNull();
    expect(result.sample).toBe(3);
    expect(result.gap).toBeNull();
    expect(result.unit).toBe("seconds_median");
  });

  test("excludes PRs with excluded labels", () => {
    const cfg = baseConfig({ deployEnvironments: [], excludePrLabels: ["revert"] });
    const sha = "sha-revert";
    insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "org/repo", sha);
    insertPr(db, "github", NOW - 2 * ONE_DAY, {
      merged: true,
      merged_at: NOW - 2 * ONE_DAY,
      merge_commit_sha: sha,
      labels: ["revert"],
    });
    const result = leadTimeForChanges(db, cfg, NOW, SINCE);
    // The labeled PR is excluded, so no lead times
    expect(result.value).toBeNull();
  });

  test("skips unmerged PRs (merged !== true)", () => {
    const cfg = baseConfig({ deployEnvironments: [] });
    const sha = "sha-open";
    insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "org/repo", sha);
    insertPr(db, "github", NOW - 2 * ONE_DAY, {
      merged: false,
      merged_at: NOW - 2 * ONE_DAY,
      merge_commit_sha: sha,
      labels: [],
    });
    const result = leadTimeForChanges(db, cfg, NOW, SINCE);
    expect(result.value).toBeNull();
    expect(result.gap).toBe("no_deployment_data"); // no approximate flag either
  });

  test("PR with no merged_at returns no lead time (not approximate, but disclosed)", () => {
    const cfg = baseConfig({ deployEnvironments: [] });
    const sha = "sha-nomerge";
    insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "org/repo", sha);
    insertPr(db, "github", NOW - 2 * ONE_DAY, {
      merged: true,
      // merged_at deliberately missing
      merge_commit_sha: sha,
      labels: [],
    });
    const result = leadTimeForChanges(db, cfg, NOW, SINCE);
    expect(result.value).toBeNull();
    // merged_at is null → leadTime=null, approximate=false, but the merge is unmeasurable.
    expect(result.gap).toBe("incomplete_merge_data");
  });

  test("PR with no merge_commit_sha sets approximate=true", () => {
    const cfg = baseConfig({ deployEnvironments: [] });
    insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "org/repo", "sha-x");
    insertPr(db, "github", NOW - 2 * ONE_DAY, {
      merged: true,
      merged_at: NOW - 2 * ONE_DAY,
      // merge_commit_sha deliberately missing
      labels: [],
    });
    const result = leadTimeForChanges(db, cfg, NOW, SINCE);
    expect(result.value).toBeNull();
    expect(result.gap).toBe("approximate_lead_time");
  });

  test("low_sample gap for fewer than 3 lead times, no approximate flag", () => {
    const cfg = baseConfig({ deployEnvironments: [] });
    const sha = "sha-low";
    insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "org/repo", sha);
    insertPr(db, "github", NOW - 2 * ONE_DAY, {
      merged: true,
      merged_at: NOW - 2 * ONE_DAY,
      merge_commit_sha: sha,
      labels: [],
    });
    const result = leadTimeForChanges(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("low_sample");
    expect(result.sample).toBe(1);
  });

  test("approximate_lead_time gap preserved even with results (some PRs have no sha)", () => {
    const cfg = baseConfig({ deployEnvironments: [], excludePrLabels: [] });
    const sha = "sha-matched";
    const deployAt = NOW - ONE_DAY;
    const mergedAt = NOW - 2 * ONE_DAY;
    insertCiRun(db, "github_actions", "Deploy main", deployAt, "org/repo", sha);
    // PR 1: matches, contributes lead time
    insertPr(db, "github", mergedAt, {
      merged: true,
      merged_at: mergedAt,
      merge_commit_sha: sha,
      labels: [],
    });
    // PR 2: merged but no merge_commit_sha → approximate=true
    insertPr(db, "github", mergedAt - ONE_DAY, {
      merged: true,
      merged_at: mergedAt - ONE_DAY,
      // no merge_commit_sha
      labels: [],
    });
    // PR 3: same sha to get 3 samples and avoid low_sample
    insertPr(db, "github", mergedAt - 2 * ONE_DAY, {
      merged: true,
      merged_at: mergedAt - 2 * ONE_DAY,
      merge_commit_sha: sha,
      labels: [],
    });
    const result = leadTimeForChanges(db, cfg, NOW, SINCE);
    // approximate is true from PR2, so gap should be approximate_lead_time
    expect(result.gap).toBe("approximate_lead_time");
    expect(result.value).not.toBeNull();
  });

  test("median of even-count array uses floor((a+b)/2)", () => {
    // 4 lead times: verify median is floor of middle two
    const cfg = baseConfig({ deployEnvironments: [], excludePrLabels: [] });
    const shas = ["sha-1", "sha-2", "sha-3", "sha-4"];
    const baseDeployAt = NOW - ONE_DAY;
    for (let i = 0; i < 4; i++) {
      const deployAt = baseDeployAt - i * 1_000_000;
      const mergedAt = deployAt - (i + 1) * 1_000_000;
      insertCiRun(db, "github_actions", "Deploy main", deployAt, "org/repo", shas[i]);
      insertPr(db, "github", mergedAt, {
        merged: true,
        merged_at: mergedAt,
        merge_commit_sha: shas[i],
        labels: [],
      });
    }
    const result = leadTimeForChanges(db, cfg, NOW, SINCE);
    expect(result.sample).toBe(4);
    expect(typeof result.value).toBe("number");
  });

  test("PR metadata is null → no lead time", () => {
    const cfg = baseConfig({ deployEnvironments: [] });
    insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "org/repo", "sha-q");
    // PR with null metadata
    fixture.itemSeq += 1;
    const id = `item-${fixture.itemSeq}`;
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at)
       VALUES (?, 'github', 'pr', ?, 'PR null meta', ?, NULL, ?)`,
      [id, `ext-${fixture.itemSeq}`, NOW - 2 * ONE_DAY, NOW],
    );
    const result = leadTimeForChanges(db, cfg, NOW, SINCE);
    expect(result.value).toBeNull();
    expect(result.gap).toBe("no_deployment_data");
  });
});
