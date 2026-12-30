import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { githubActionsRunMetadata } from "../../../src/connectors/github-actions-sync.ts";
import { CURRENT_SCHEMA_VERSION } from "../../../src/index/local-index.ts";
import { computeDeployPreflight } from "../../../src/preflight/preflight.ts";
import { openSeededDbFile } from "../../helpers/migrated-db-seed.ts";
import { cfg } from "./preflight.test-helpers.ts";

let ciRunSeq = 0;

function seedCiRun(
  db: Database,
  id: string,
  opts: {
    service: string;
    title: string;
    conclusion: "success" | "failure" | "cancelled" | "timed_out";
    branch: string;
    headSha?: string;
    workflowName?: string;
    modifiedAtMs: number;
    url?: string;
  },
) {
  // Built through the real writer's mapper (canonical branch/repo/workflow_name/conclusion),
  // with the external_id shape it writes: `${repo}#run-${n}`.
  const repo = "nimbus-agent/payments";
  const run: Record<string, unknown> = {
    id: ++ciRunSeq,
    status: "completed",
    conclusion: opts.conclusion,
    head_branch: opts.branch,
  };
  if (opts.headSha) run.head_sha = opts.headSha;
  if (opts.workflowName) run.name = opts.workflowName;
  const meta = githubActionsRunMetadata(repo, run, opts.modifiedAtMs);
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url,
                       modified_at, author_id, metadata, synced_at, pinned)
     VALUES (?, ?, 'ci_run', ?, ?, '', ?, NULL, ?, NULL, ?, ?, 0)`,
    [
      id,
      opts.service,
      `${repo}#run-${ciRunSeq}`,
      opts.title,
      opts.url ?? null,
      opts.modifiedAtMs,
      JSON.stringify(meta),
      opts.modifiedAtMs,
    ],
  );
}

function seedPr(
  db: Database,
  id: string,
  opts: {
    service: string;
    repo?: string;
    project?: string;
    number: number;
    state: "open" | "closed";
    title?: string;
    mergeableState?: string | null;
    modifiedAtMs: number;
    url?: string;
  },
) {
  const meta: Record<string, unknown> = {
    number: opts.number,
    state: opts.state,
  };
  if (opts.repo) meta.repo = opts.repo;
  if (opts.project) meta.project = opts.project;
  if (opts.mergeableState !== undefined) meta.mergeable_state = opts.mergeableState;
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url,
                       modified_at, author_id, metadata, synced_at, pinned)
     VALUES (?, ?, 'pr', ?, ?, '', ?, NULL, ?, NULL, ?, ?, 0)`,
    [
      id,
      opts.service,
      id,
      opts.title ?? `PR #${opts.number}`,
      opts.url ?? null,
      opts.modifiedAtMs,
      JSON.stringify(meta),
      opts.modifiedAtMs,
    ],
  );
}

describe("computeDeployPreflight: failing_ci_runs check", () => {
  let dir: string;
  let db: Database;
  const now = 1_715_000_000_000;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus-preflight-ci-"));
    db = openSeededDbFile(join(dir, "nimbus.db"), CURRENT_SCHEMA_VERSION);
  });
  afterEach(() => {
    db.close();
    try {
      // maxRetries: 0 / retryDelay: 0 — a pinned handle must fail FAST rather than block
      // the hook's timeout budget; a leaked temp dir is the accepted trade-off (#972,
      // #973). Do NOT turn this back into a blocking retry.
      rmSync(dir, { recursive: true, force: true, maxRetries: 0, retryDelay: 0 });
    } catch {
      /* non-fatal */
    }
  });

  it("counts only failing/cancelled/timed_out runs on the target branch", () => {
    seedCiRun(db, "github_actions:r1", {
      service: "github_actions",
      title: "Deploy production",
      conclusion: "failure",
      branch: "main",
      workflowName: "Deploy production",
      modifiedAtMs: now - 60_000,
    });
    seedCiRun(db, "github_actions:r2", {
      service: "github_actions",
      title: "CI lint",
      conclusion: "success",
      branch: "main",
      workflowName: "CI lint",
      modifiedAtMs: now - 30_000,
    });
    seedCiRun(db, "github_actions:r3", {
      service: "github_actions",
      title: "Deploy production",
      conclusion: "failure",
      branch: "feature-x",
      workflowName: "Deploy production",
      modifiedAtMs: now - 90_000,
    });
    const out = computeDeployPreflight(db, cfg(), "main", now, 10);
    expect(out.checks.failing_ci_runs.count).toBe(1);
  });

  it("groups by workflow_name and keeps only the most recent failing run per workflow", () => {
    seedCiRun(db, "github_actions:old", {
      service: "github_actions",
      title: "Deploy production",
      conclusion: "failure",
      branch: "main",
      workflowName: "Deploy production",
      modifiedAtMs: now - 3 * 60_000,
    });
    seedCiRun(db, "github_actions:mid", {
      service: "github_actions",
      title: "Deploy production",
      conclusion: "failure",
      branch: "main",
      workflowName: "Deploy production",
      modifiedAtMs: now - 2 * 60_000,
    });
    seedCiRun(db, "github_actions:newest", {
      service: "github_actions",
      title: "Deploy production",
      conclusion: "failure",
      branch: "main",
      workflowName: "Deploy production",
      modifiedAtMs: now - 60_000,
    });
    const out = computeDeployPreflight(db, cfg(), "main", now, 10);
    expect(out.checks.failing_ci_runs.count).toBe(1);
    expect(out.checks.failing_ci_runs.findings[0]?.id).toBe("github_actions:newest");
  });

  // Spec §4: a provider with no workflow_name collapses to the latest run per repo + branch.
  // The title is never a partition key (it embeds the conclusion).
  it("collapses to the latest run per repo and branch when workflow_name is missing", () => {
    seedCiRun(db, "github_actions:no_wf", {
      service: "github_actions",
      title: "Build and Test",
      conclusion: "failure",
      branch: "main",
      modifiedAtMs: now - 60_000,
    });
    seedCiRun(db, "github_actions:no_wf_2", {
      service: "github_actions",
      // A DIFFERENT title, so this fails if partitioning ever returns to the title.
      title: "Build and Test (failed)",
      conclusion: "failure",
      branch: "main",
      modifiedAtMs: now - 120_000,
    });
    const out = computeDeployPreflight(db, cfg(), "main", now, 10);
    expect(out.checks.failing_ci_runs.count).toBe(1);
    expect(out.checks.failing_ci_runs.findings[0]?.id).toBe("github_actions:no_wf");
  });

  it("emits gap='no_repos' when cfg.repos is empty", () => {
    const out = computeDeployPreflight(db, cfg({ repos: [] }), "main", now, 10);
    expect(out.checks.failing_ci_runs.count).toBe(0);
    expect(out.checks.failing_ci_runs.gap).toBe("no_repos");
  });
});

describe("computeDeployPreflight: merge_conflicts check", () => {
  let dir: string;
  let db: Database;
  const now = 1_715_000_000_000;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus-preflight-pr-"));
    db = openSeededDbFile(join(dir, "nimbus.db"), CURRENT_SCHEMA_VERSION);
  });
  afterEach(() => {
    db.close();
    try {
      // maxRetries: 0 / retryDelay: 0 — a pinned handle must fail FAST rather than block
      // the hook's timeout budget; a leaked temp dir is the accepted trade-off (#972,
      // #973). Do NOT turn this back into a blocking retry.
      rmSync(dir, { recursive: true, force: true, maxRetries: 0, retryDelay: 0 });
    } catch {
      /* non-fatal */
    }
  });

  it("counts open PRs with mergeable_state='dirty' on matching repos", () => {
    seedPr(db, "github:pr_1", {
      service: "github",
      repo: "nimbus-agent/payments",
      number: 1,
      state: "open",
      mergeableState: "dirty",
      modifiedAtMs: now - 60_000,
    });
    seedPr(db, "github:pr_2", {
      service: "github",
      repo: "nimbus-agent/payments",
      number: 2,
      state: "open",
      mergeableState: "clean",
      modifiedAtMs: now - 30_000,
    });
    seedPr(db, "github:pr_3_closed", {
      service: "github",
      repo: "nimbus-agent/payments",
      number: 3,
      state: "closed",
      mergeableState: "dirty",
      modifiedAtMs: now - 90_000,
    });
    const out = computeDeployPreflight(db, cfg(), "main", now, 10);
    expect(out.checks.merge_conflicts.count).toBe(1);
    expect(out.checks.merge_conflicts.gap).toBeNull();
  });

  it("emits gap='unknown_mergeable_state' when any matching open PR has null mergeable_state", () => {
    seedPr(db, "github:pr_dirty", {
      service: "github",
      repo: "nimbus-agent/payments",
      number: 1,
      state: "open",
      mergeableState: "dirty",
      modifiedAtMs: now - 60_000,
    });
    seedPr(db, "github:pr_unknown", {
      service: "github",
      repo: "nimbus-agent/payments",
      number: 2,
      state: "open",
      mergeableState: null,
      modifiedAtMs: now - 30_000,
    });
    const out = computeDeployPreflight(db, cfg(), "main", now, 10);
    expect(out.checks.merge_conflicts.count).toBe(1);
    expect(out.checks.merge_conflicts.gap).toBe("unknown_mergeable_state");
  });

  it("excludes PRs from non-matching repos", () => {
    seedPr(db, "github:other_repo", {
      service: "github",
      repo: "nimbus-agent/other",
      number: 1,
      state: "open",
      mergeableState: "dirty",
      modifiedAtMs: now - 60_000,
    });
    const out = computeDeployPreflight(db, cfg(), "main", now, 10);
    expect(out.checks.merge_conflicts.count).toBe(0);
  });
});

describe("computeDeployPreflight: max_findings", () => {
  let dir: string;
  let db: Database;
  const now = 1_715_000_000_000;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus-preflight-max-"));
    db = openSeededDbFile(join(dir, "nimbus.db"), CURRENT_SCHEMA_VERSION);
  });
  afterEach(() => {
    db.close();
    try {
      // maxRetries: 0 / retryDelay: 0 — a pinned handle must fail FAST rather than block
      // the hook's timeout budget; a leaked temp dir is the accepted trade-off (#972,
      // #973). Do NOT turn this back into a blocking retry.
      rmSync(dir, { recursive: true, force: true, maxRetries: 0, retryDelay: 0 });
    } catch {
      /* non-fatal */
    }
  });

  it("caps findings independently per check", () => {
    for (let i = 0; i < 12; i++) {
      seedPr(db, `github:pr_${i}`, {
        service: "github",
        repo: "nimbus-agent/payments",
        number: i,
        state: "open",
        mergeableState: "dirty",
        modifiedAtMs: now - i * 60_000,
      });
    }
    const out = computeDeployPreflight(db, cfg(), "main", now, 3);
    expect(out.checks.merge_conflicts.count).toBe(12);
    expect(out.checks.merge_conflicts.findings).toHaveLength(3);
  });
});
