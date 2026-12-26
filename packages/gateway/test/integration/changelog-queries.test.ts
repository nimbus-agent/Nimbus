import { describe, expect, test } from "bun:test";
import {
  nonGithubMergedPrCount,
  selectDeployments,
  selectIncidentsOpened,
  selectMergedPrs,
} from "../../src/agents/changelog-queries.ts";
import { gitlabMrMetadata } from "../../src/connectors/_lib/gitlab/events.ts";
import { bitbucketPrMetadata } from "../../src/connectors/bitbucket-sync.ts";
import { createMemoryIndexDb } from "../../src/connectors/connector-sync-test-helpers.ts";
import { githubActionsRunMetadata } from "../../src/connectors/github-actions-sync.ts";
import { extractPrMetadataForIndex } from "../../src/connectors/github-sync.ts";
import { DEFAULT_DEPLOY_WORKFLOW_PATTERN } from "../../src/metrics/dora-config.ts";
import {
  DAY,
  insertItem,
  mergedGithubMeta,
  NOW,
  scopedWindow,
  serviceConfig,
  W,
} from "./changelog-queries.test-helpers.ts";

/** Metadata for a successful GitHub Actions run, built by the real mapper. */
function successfulRunMeta(repo: string, name: string): Record<string, unknown> {
  return githubActionsRunMetadata(
    repo,
    { id: 1, name, status: "completed", conclusion: "success" },
    NOW,
  );
}

describe("changelog queries against the real migrated schema", () => {
  test("a merged PR inside the window is returned; one merged before it is not", () => {
    const db = createMemoryIndexDb();
    insertItem(db, {
      id: "github:1",
      service: "github",
      type: "pr",
      title: "In window",
      modifiedAt: NOW,
      meta: mergedGithubMeta(NOW - DAY),
    });
    insertItem(db, {
      id: "github:2",
      service: "github",
      type: "pr",
      title: "Too old",
      modifiedAt: NOW,
      meta: mergedGithubMeta(NOW - 30 * DAY),
    });

    const rows = selectMergedPrs(db, W);
    expect(rows.map((r) => r.title)).toEqual(["In window"]);
    expect(rows[0]?.timeSource).toBe("event");
  });

  test("an OPEN PR is excluded even though modified_at is inside the window", () => {
    // The whole point of event-time windowing: modified_at says "touched", not "merged".
    const db = createMemoryIndexDb();
    insertItem(db, {
      id: "github:3",
      service: "github",
      type: "pr",
      title: "Still open",
      modifiedAt: NOW - DAY,
      meta: extractPrMetadataForIndex(
        "org/web",
        {
          number: 3,
          state: "open",
          merged: false,
          created_at: new Date(NOW - 2 * DAY).toISOString(),
        },
        NOW,
      ),
    });
    expect(selectMergedPrs(db, W)).toEqual([]);
  });

  test("malformed metadata JSON does not throw", () => {
    // json_extract RAISES on malformed JSON in this position; json_valid must guard it.
    const db = createMemoryIndexDb();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at)
       VALUES ('github:4','github','pr','4','Broken',?,'{not json',?)`,
      [NOW, NOW],
    );
    expect(() => selectMergedPrs(db, W)).not.toThrow();
  });

  test("the window is half-open: an event exactly at nowMs is excluded", () => {
    const db = createMemoryIndexDb();
    insertItem(db, {
      id: "github:5",
      service: "github",
      type: "pr",
      title: "On the edge",
      modifiedAt: NOW,
      meta: mergedGithubMeta(NOW),
    });
    expect(selectMergedPrs(db, W)).toEqual([]);
  });

  test("non-GitHub merged PRs are counted for disclosure, not silently dropped", () => {
    const db = createMemoryIndexDb();
    insertItem(db, {
      id: "gitlab:9",
      service: "gitlab",
      type: "pr",
      title: "Merged MR",
      modifiedAt: NOW - DAY,
      meta: gitlabMrMetadata(
        {
          pathWithNamespace: "group/proj",
          iid: 9,
          actionName: "accepted",
          eventCreatedAt: new Date(NOW - DAY).toISOString(),
        },
        null,
      ),
    });
    insertItem(db, {
      id: "bitbucket:9",
      service: "bitbucket",
      type: "pr",
      title: "Merged Bitbucket PR",
      modifiedAt: NOW - DAY,
      meta: bitbucketPrMetadata(
        "ws/repo",
        { id: 9, state: "MERGED", created_on: new Date(NOW - 9 * DAY).toISOString() },
        "Dana",
      ),
    });
    // A1 behaviour change: the GitLab row (formerly hand-written `{ state: "merged" }`, counted as
    // unlisted) now carries `merged_at` from the real writer and is LISTED; only the Bitbucket
    // row, which has no merge time, is counted for disclosure.
    expect(selectMergedPrs(db, W).map((r) => r.id)).toEqual(["gitlab:9"]);
    expect(nonGithubMergedPrCount(db, W)).toBe(1);
  });

  test("a successful CI run that is not a deploy is excluded", () => {
    // Counting every green ci_run would report "Run tests" and "Lint" as deployments.
    const db = createMemoryIndexDb();
    insertItem(db, {
      id: "gha:1",
      service: "github_actions",
      type: "ci_run",
      title: "Run tests",
      modifiedAt: NOW - DAY,
      meta: successfulRunMeta("org/web", "Run tests"),
    });
    insertItem(db, {
      id: "gha:2",
      service: "github_actions",
      type: "ci_run",
      title: "Deploy to prod",
      modifiedAt: NOW - DAY,
      meta: successfulRunMeta("org/web", "Deploy to prod"),
    });

    const rows = selectDeployments(db, W, new RegExp(DEFAULT_DEPLOY_WORKFLOW_PATTERN));
    expect(rows.map((r) => r.title)).toEqual(["Deploy to prod"]);
  });

  test("an annotated deploy is timed from finished_at_ms, a real event time", () => {
    const db = createMemoryIndexDb();
    insertItem(db, {
      id: "dep:1",
      service: "github_actions",
      type: "deployment",
      title: "web",
      modifiedAt: NOW,
      meta: {},
    });
    db.run(
      `INSERT INTO deployment_items (id, provider, nimbus_service_id, environment, sha, ref,
        started_at_ms, finished_at_ms, conclusion, created_at)
       VALUES ('dep:1','github-actions','web','staging','abc','main',?,?,'success',?)`,
      [NOW - 2 * DAY, NOW - DAY, NOW],
    );

    const rows = selectDeployments(db, W, new RegExp(DEFAULT_DEPLOY_WORKFLOW_PATTERN));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.atMs).toBe(NOW - DAY);
    // A real column, not modified_at — so not an approximation.
    expect(rows[0]?.timeSource).toBe("event");
    // Staging counts: a changelog answers "what happened", and the environment is on the entry.
    expect(rows[0]?.title).toContain("staging");
  });

  test("an incident without opened_at_ms is excluded", () => {
    const db = createMemoryIndexDb();
    insertItem(db, {
      id: "pagerduty:1",
      service: "pagerduty",
      type: "incident",
      title: "No time",
      modifiedAt: NOW - DAY,
      meta: {},
    });
    expect(selectIncidentsOpened(db, W)).toEqual([]);
  });

  test("selectMergedPrs scopes to the configured repo URN; a different repo's merged PR is excluded", () => {
    const db = createMemoryIndexDb();
    const cfg = serviceConfig();
    insertItem(db, {
      id: "github:10",
      service: "github",
      type: "pr",
      title: "In scope",
      modifiedAt: NOW,
      meta: mergedGithubMeta(NOW - DAY, "org/web"),
    });
    insertItem(db, {
      id: "github:11",
      service: "github",
      type: "pr",
      title: "Other repo",
      modifiedAt: NOW,
      meta: mergedGithubMeta(NOW - DAY, "org/other"),
    });

    const rows = selectMergedPrs(db, scopedWindow(cfg));
    expect(rows.map((r) => r.title)).toEqual(["In scope"]);
  });

  test("a repository of the same name on another host is another service's work", () => {
    const db = createMemoryIndexDb();
    insertItem(db, {
      id: "github:12",
      service: "github",
      type: "pr",
      title: "On GitHub",
      modifiedAt: NOW,
      meta: mergedGithubMeta(NOW - DAY, "org/web"),
    });
    insertItem(db, {
      id: "gitlab:12",
      service: "gitlab",
      type: "pr",
      title: "On GitLab",
      modifiedAt: NOW,
      meta: gitlabMrMetadata(
        {
          pathWithNamespace: "org/web",
          iid: 12,
          actionName: "accepted",
          eventCreatedAt: new Date(NOW - DAY).toISOString(),
        },
        null,
      ),
    });
    const titles = (provider: "github" | "gitlab"): string[] =>
      selectMergedPrs(
        db,
        scopedWindow(serviceConfig({ repos: [{ provider, providerId: "org/web" }] })),
      ).map((r) => r.title);
    expect(titles("github")).toEqual(["On GitHub"]);
    expect(titles("gitlab")).toEqual(["On GitLab"]);
  });

  test("selectDeployments' CI-run leg scopes to the configured repo URN", () => {
    const db = createMemoryIndexDb();
    const cfg = serviceConfig();
    insertItem(db, {
      id: "gha:10",
      service: "github_actions",
      type: "ci_run",
      title: "Deploy to prod",
      modifiedAt: NOW - DAY,
      meta: successfulRunMeta("org/web", "Deploy to prod"),
    });
    insertItem(db, {
      id: "gha:11",
      service: "github_actions",
      type: "ci_run",
      title: "Deploy to prod",
      modifiedAt: NOW - DAY,
      meta: successfulRunMeta("org/other", "Deploy to prod"),
    });

    const rows = selectDeployments(db, scopedWindow(cfg), cfg.deployWorkflowPattern);
    expect(rows.map((r) => r.id)).toEqual(["gha:10"]);
  });

  test("selectDeployments' annotated leg scopes to nimbus_service_id, not the CI connector's item.service", () => {
    const db = createMemoryIndexDb();
    const cfg = serviceConfig(); // serviceId: "web"
    insertItem(db, {
      id: "dep:2",
      service: "github_actions",
      type: "deployment",
      title: "web",
      modifiedAt: NOW,
      meta: {},
    });
    db.run(
      `INSERT INTO deployment_items (id, provider, nimbus_service_id, environment, sha, ref,
        started_at_ms, finished_at_ms, conclusion, created_at)
       VALUES ('dep:2','github-actions','web','prod','abc','main',?,?,'success',?)`,
      [NOW - 2 * DAY, NOW - DAY, NOW],
    );
    insertItem(db, {
      id: "dep:3",
      service: "github_actions",
      type: "deployment",
      title: "other",
      modifiedAt: NOW,
      meta: {},
    });
    db.run(
      `INSERT INTO deployment_items (id, provider, nimbus_service_id, environment, sha, ref,
        started_at_ms, finished_at_ms, conclusion, created_at)
       VALUES ('dep:3','github-actions','other-service','prod','def','main',?,?,'success',?)`,
      [NOW - 2 * DAY, NOW - DAY, NOW],
    );

    const rows = selectDeployments(db, scopedWindow(cfg), cfg.deployWorkflowPattern);
    expect(rows.map((r) => r.id)).toEqual(["dep:2"]);
  });
});
