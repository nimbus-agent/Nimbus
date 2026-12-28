import { describe, expect, test } from "bun:test";
import {
  type CanonicalCiRunKey,
  CI_RUN_EMITTED_KEYS,
} from "../../../src/connectors/ci-run-meta.ts";
import {
  createGithubActionsSyncable,
  githubActionsRunMetadata,
} from "../../../src/connectors/github-actions-sync.ts";
import type { ConnectorSyncFixture } from "../../helpers/connector-sync-harness.ts";
import { MockFetch } from "../../helpers/mock-fetch.ts";
import {
  decodeCursorJson,
  ENSURE_MCP,
  RUNS_URL_ACME_REPO_A,
  seedGithubRepo,
  withIsolatedFixture,
} from "./github-actions-sync.test-helpers.ts";

describe("githubActionsRunMetadata (ci_run contract)", () => {
  const NOW = Date.parse("2026-10-08T12:00:00Z");
  const run = (o: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 99,
    name: "Deploy production",
    status: "completed",
    conclusion: "timed_out",
    event: "push",
    head_branch: "main",
    head_sha: "abc123",
    run_started_at: "2026-10-08T11:00:00Z",
    updated_at: "2026-10-08T11:10:00Z",
    ...o,
  });

  test("writes canonical keys from the real API shape, including the new repo", () => {
    const m = githubActionsRunMetadata("acme/repo-a", run(), NOW);
    expect(m["conclusion"]).toBe("failure");
    expect(m["conclusion_raw"]).toBe("timed_out");
    expect(m["branch"]).toBe("main");
    expect(m["repo"]).toBe("acme/repo-a");
    expect(m["workflow_name"]).toBe("Deploy production");
    expect(m["head_sha"]).toBe("abc123");
    expect(m["meta_v"]).toBe(1);
    // raw keys survive for display
    expect(m["headBranch"]).toBe("main");
    expect(m["durationMs"]).toBe(10 * 60 * 1000);
  });

  test("an in-progress run is running; conclusion_raw falls back to status", () => {
    const m = githubActionsRunMetadata(
      "acme/repo-a",
      run({ status: "in_progress", conclusion: null }),
      NOW,
    );
    expect(m["conclusion"]).toBe("running");
    expect(m["conclusion_raw"]).toBe("in_progress");
  });

  test("emits exactly the keys the contract table declares", () => {
    const m = githubActionsRunMetadata("acme/repo-a", run({ conclusion: "success" }), NOW);
    const canonical = Object.keys(m).filter((k) =>
      CI_RUN_EMITTED_KEYS.github_actions.has(k as CanonicalCiRunKey),
    );
    expect(new Set(canonical)).toEqual(new Set(CI_RUN_EMITTED_KEYS.github_actions));
  });
});

describe("github-actions-sync — refreshing a run first synced mid-run", () => {
  const RUN_ONE_REPO = RUNS_URL_ACME_REPO_A;

  function storedConclusion(f: ConnectorSyncFixture, externalId: string): unknown {
    const row = f.db
      .query<{ metadata: string }, [string]>(
        "SELECT metadata FROM item WHERE service = 'github_actions' AND external_id = ?",
      )
      .get(externalId);
    return (JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>)["conclusion"];
  }

  test("a run stored as in_progress is re-written when the list returns it finished, cursor intact", async () => {
    await withIsolatedFixture(async (iso) => {
      await iso.vault.set("github.pat", "github-stub-pat");
      seedGithubRepo(iso.createSyncContext("github_actions"), "acme/repo-a");
      const recentTs = new Date(Date.now() - 60_000).toISOString();
      iso.fetchMock.respond("GET", RUN_ONE_REPO, {
        workflow_runs: [{ id: 5, created_at: recentTs, status: "in_progress", conclusion: null }],
      });
      const first = await createGithubActionsSyncable(ENSURE_MCP).sync(
        iso.createSyncContext("github_actions"),
        null,
      );
      expect(storedConclusion(iso, "acme/repo-a#run-5")).toBe("running");
      iso.fetchMock.restore();

      const second = new MockFetch();
      second.install();
      try {
        second.respond("GET", RUN_ONE_REPO, {
          workflow_runs: [
            { id: 5, created_at: recentTs, status: "completed", conclusion: "failure" },
          ],
        });
        const res = await createGithubActionsSyncable(ENSURE_MCP).sync(
          iso.createSyncContext("github_actions"),
          first.cursor,
        );
        expect(res.itemsUpserted).toBe(1);
        expect(storedConclusion(iso, "acme/repo-a#run-5")).toBe("failure");
        expect(decodeCursorJson(res.cursor!)).toEqual({ repos: { "acme/repo-a": 5 } });
      } finally {
        second.restore();
      }
    });
  });

  test("a run that fell off the list stays running, and no extra request is made", async () => {
    await withIsolatedFixture(async (iso) => {
      await iso.vault.set("github.pat", "github-stub-pat");
      seedGithubRepo(iso.createSyncContext("github_actions"), "acme/repo-a");
      const recentTs = new Date(Date.now() - 60_000).toISOString();
      iso.fetchMock.respond("GET", RUN_ONE_REPO, {
        workflow_runs: [{ id: 5, created_at: recentTs, status: "in_progress", conclusion: null }],
      });
      const first = await createGithubActionsSyncable(ENSURE_MCP).sync(
        iso.createSyncContext("github_actions"),
        null,
      );
      iso.fetchMock.restore();

      const second = new MockFetch();
      second.install();
      try {
        second.respond("GET", RUN_ONE_REPO, {
          workflow_runs: [
            { id: 6, created_at: recentTs, status: "completed", conclusion: "success" },
          ],
        });
        await createGithubActionsSyncable(ENSURE_MCP).sync(
          iso.createSyncContext("github_actions"),
          first.cursor,
        );
        expect(storedConclusion(iso, "acme/repo-a#run-5")).toBe("running");
        expect(second.calls).toHaveLength(1);
      } finally {
        second.restore();
      }
    });
  });
});
