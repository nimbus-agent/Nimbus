import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { gitlabMrMetadata } from "../connectors/_lib/gitlab/events.ts";
import { bitbucketPrMetadata } from "../connectors/bitbucket-sync.ts";
import { githubActionsRunMetadata } from "../connectors/github-actions-sync.ts";
import { extractPrMetadataForIndex } from "../connectors/github-sync.ts";
import { leadTimeForChanges } from "./dora.ts";
import type { ServiceConfig } from "./dora-config.ts";
import {
  baseConfig,
  freshDb,
  NOW,
  ONE_DAY,
  SINCE,
  setupDoraTests,
} from "./testing/dora.test-helpers.ts";

const { resetSeq, insertItem, insertCiRun, insertPr } = setupDoraTests();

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

  test("lead time matches a deploy by canonical head_sha when the raw headSha is absent", () => {
    const cfg = baseConfig({ deployEnvironments: [] });
    const meta = githubActionsRunMetadata(
      "org/repo",
      {
        id: 1,
        name: "Deploy main",
        status: "completed",
        conclusion: "success",
        head_branch: "main",
        head_sha: "m1",
      },
      NOW,
    );
    // Strip the raw key: a post-A1 writer that stops emitting it must not break the join.
    delete meta["headSha"];
    expect(meta["head_sha"]).toBe("m1");
    insertItem(db, "github_actions", "ci_run", "Deploy main", NOW - ONE_DAY, meta);
    insertPr(db, "github", NOW - 2 * ONE_DAY, {
      merged: true,
      merged_at: NOW - 2 * ONE_DAY,
      merge_commit_sha: "m1",
      labels: [],
    });
    const result = leadTimeForChanges(db, cfg, NOW, SINCE);
    expect(result.value).toBe(ONE_DAY / 1000);
  });

  test("lead time raw headSha fallback applies only when meta_v is absent", () => {
    const cfg = baseConfig({ deployEnvironments: [] });
    const run = (name: string, versioned: boolean): Record<string, unknown> => {
      const meta: Record<string, unknown> = {
        ...githubActionsRunMetadata(
          "org/repo",
          {
            id: 1,
            name,
            status: "completed",
            conclusion: "success",
            head_branch: "main",
            head_sha: "m1",
          },
          NOW,
        ),
      };
      // Only the raw key remains; a pre-A1 row additionally has no meta_v.
      delete meta["head_sha"];
      meta["headSha"] = "m1";
      if (!versioned) {
        delete meta["meta_v"];
      }
      return meta;
    };
    const pr = {
      merged: true,
      merged_at: NOW - 2 * ONE_DAY,
      merge_commit_sha: "m1",
      labels: [],
    };
    insertItem(
      db,
      "github_actions",
      "ci_run",
      "Deploy main",
      NOW - ONE_DAY,
      run("Deploy main", true),
    );
    insertPr(db, "github", NOW - 2 * ONE_DAY, pr);
    expect(leadTimeForChanges(db, cfg, NOW, SINCE).value).toBeNull();
    db.run("DELETE FROM item");
    insertItem(
      db,
      "github_actions",
      "ci_run",
      "Deploy main",
      NOW - ONE_DAY,
      run("Deploy main", false),
    );
    insertPr(db, "github", NOW - 2 * ONE_DAY, pr);
    expect(leadTimeForChanges(db, cfg, NOW, SINCE).value).toBe(ONE_DAY / 1000);
  });

  test("DORA lead time is non-null over real-writer rows", () => {
    const cfg = baseConfig({ deployEnvironments: [] });
    const t = NOW - 5 * ONE_DAY;
    insertItem(
      db,
      "github_actions",
      "ci_run",
      "Deploy prod",
      t + 3_600_000,
      githubActionsRunMetadata(
        "org/repo",
        {
          id: 1,
          name: "Deploy prod",
          status: "completed",
          conclusion: "success",
          head_branch: "main",
          head_sha: "m1",
          created_at: new Date(t + 3_600_000).toISOString(),
        },
        NOW,
      ),
    );
    insertItem(
      db,
      "github",
      "pr",
      "PR",
      t,
      extractPrMetadataForIndex("org/repo", {
        number: 7,
        state: "closed",
        merged: true,
        created_at: new Date(t - ONE_DAY).toISOString(),
        merged_at: new Date(t).toISOString(),
        merge_commit_sha: "m1",
      }),
    );
    const result = leadTimeForChanges(db, cfg, NOW, SINCE);
    expect(result.value).toBe(3600);
  });

  describe("merge-time and label disclosure", () => {
    const multiForge = (overrides?: Partial<ServiceConfig>): ServiceConfig =>
      baseConfig({
        deployEnvironments: [],
        repos: [
          { provider: "github", providerId: "org/repo" },
          { provider: "bitbucket", providerId: "org/repo" },
          { provider: "gitlab", providerId: "org/repo" },
        ],
        ...overrides,
      });
    const seedBitbucketMerged = (): void => {
      insertItem(
        db,
        "bitbucket",
        "pr",
        "BB PR",
        NOW - 2 * ONE_DAY,
        bitbucketPrMetadata("org/repo", { id: 5, state: "MERGED" }, undefined),
      );
    };
    const seedGitlabMerged = (): void => {
      insertItem(
        db,
        "gitlab",
        "pr",
        "GL MR",
        NOW - 2 * ONE_DAY,
        gitlabMrMetadata(
          {
            pathWithNamespace: "org/repo",
            iid: 9,
            actionName: "accepted",
            eventCreatedAt: new Date(NOW - 2 * ONE_DAY).toISOString(),
          },
          null,
        ),
      );
    };
    const seedMeasuredGithub = (stripLabels: boolean): void => {
      insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "org/repo", "sha-ok");
      const meta = extractPrMetadataForIndex("org/repo", {
        number: 3,
        state: "closed",
        merged: true,
        labels: [],
        merged_at: new Date(NOW - 2 * ONE_DAY).toISOString(),
        merge_commit_sha: "sha-ok",
      });
      // Deliberate legacy shape: a measured PR row that carries no labels array at all.
      if (stripLabels) delete meta["labels"];
      insertItem(db, "github", "pr", "GH PR", NOW - 2 * ONE_DAY, meta);
    };

    test("a merged Bitbucket PR with no merge time reports incomplete_merge_data, not no_deployment_data", () => {
      insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "org/repo", "sha-x");
      seedBitbucketMerged();
      expect(leadTimeForChanges(db, multiForge(), NOW, SINCE).gap).toBe("incomplete_merge_data");
    });

    test("a GitHub-only service with default excludePrLabels gains no new gap", () => {
      seedMeasuredGithub(false);
      const r = leadTimeForChanges(db, baseConfig({ deployEnvironments: [] }), NOW, SINCE);
      expect(r.gap === null || r.gap === "low_sample").toBe(true);
    });

    test("a measured lead time with a PR that carries no labels reports pr_labels_unavailable", () => {
      seedMeasuredGithub(true);
      // Enough measured samples to clear low_sample is not needed: the label gap outranks it.
      const r = leadTimeForChanges(db, baseConfig({ deployEnvironments: [] }), NOW, SINCE);
      expect(r.value).not.toBeNull();
      expect(r.gap).toBe("pr_labels_unavailable");
    });

    test("a GitLab MR (no labels, no merge sha) next to a measured PR is approximate, which outranks", () => {
      seedMeasuredGithub(false);
      seedGitlabMerged();
      expect(leadTimeForChanges(db, multiForge(), NOW, SINCE).gap).toBe("approximate_lead_time");
    });

    test("approximate_lead_time outranks incomplete_merge_data", () => {
      insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "org/repo", "sha-x");
      insertPr(db, "github", NOW - 2 * ONE_DAY, {
        merged: true,
        merged_at: NOW - 2 * ONE_DAY,
        merge_commit_sha: "no-such-deploy",
        labels: [],
      });
      seedBitbucketMerged();
      expect(leadTimeForChanges(db, multiForge(), NOW, SINCE).gap).toBe("approximate_lead_time");
    });

    test("an empty excludePrLabels never reports pr_labels_unavailable", () => {
      seedMeasuredGithub(true);
      const r = leadTimeForChanges(
        db,
        baseConfig({ deployEnvironments: [], excludePrLabels: [] }),
        NOW,
        SINCE,
      );
      expect(r.gap).not.toBe("pr_labels_unavailable");
    });
  });

  test("deploy without headSha (headSha is null) doesn't match PR", () => {
    const cfg = baseConfig({ deployEnvironments: [] });
    // Deploy has null headSha (metadata has no headSha key)
    insertItem(db, "github_actions", "ci_run", "Deploy main", NOW - ONE_DAY, {
      conclusion: "success",
      repo: "org/repo",
      // headSha intentionally absent → rawHead=undefined → headSha=null
    });
    insertPr(db, "github", NOW - 2 * ONE_DAY, {
      merged: true,
      merged_at: NOW - 2 * ONE_DAY,
      merge_commit_sha: "some-sha",
      labels: [],
    });
    const result = leadTimeForChanges(db, cfg, NOW, SINCE);
    // No match (headSha=null doesn't equal "some-sha"), so approximate
    expect(result.gap).toBe("approximate_lead_time");
  });
});
