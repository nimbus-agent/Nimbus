import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createGithubActionsSyncable } from "../../../src/connectors/github-actions-sync.ts";
import {
  type ConnectorSyncFixture,
  createConnectorSyncFixture,
} from "../../helpers/connector-sync-harness.ts";
import {
  ENSURE_MCP,
  RUNS_URL_ACME_REPO_A,
  RUNS_URL_ACME_REPO_B,
  seedGithubRepo,
  withIsolatedFixture,
} from "./github-actions-sync.test-helpers.ts";

describe("github-actions-sync — credential short-circuits", () => {
  test("returns noop when pat vault key is missing", async () => {
    await withIsolatedFixture(async (iso) => {
      seedGithubRepo(iso.createSyncContext("github_actions"), "acme/repo-a");
      const syncable = createGithubActionsSyncable(ENSURE_MCP);
      const res = await syncable.sync(iso.createSyncContext("github_actions"), null);
      expect(res.itemsUpserted).toBe(0);
      expect(res.hasMore).toBe(false);
      expect(iso.fetchMock.calls).toHaveLength(0);
      expect(res.cursor).toBeNull();
    });
  });

  test("returns noop when pat is empty string", async () => {
    await withIsolatedFixture(async (iso) => {
      await iso.vault.set("github.pat", "");
      seedGithubRepo(iso.createSyncContext("github_actions"), "acme/repo-a");
      const syncable = createGithubActionsSyncable(ENSURE_MCP);
      await syncable.sync(iso.createSyncContext("github_actions"), null);
      expect(iso.fetchMock.calls).toHaveLength(0);
    });
  });

  test("returns noop when pat is whitespace-only", async () => {
    await withIsolatedFixture(async (iso) => {
      await iso.vault.set("github.pat", "   ");
      seedGithubRepo(iso.createSyncContext("github_actions"), "acme/repo-a");
      const syncable = createGithubActionsSyncable(ENSURE_MCP);
      await syncable.sync(iso.createSyncContext("github_actions"), null);
      expect(iso.fetchMock.calls).toHaveLength(0);
    });
  });

  test("returns noop when no github repos are indexed (even with valid pat)", async () => {
    await withIsolatedFixture(async (iso) => {
      await iso.vault.set("github.pat", "github-stub-pat");
      const syncable = createGithubActionsSyncable(ENSURE_MCP);
      const res = await syncable.sync(iso.createSyncContext("github_actions"), "preserved-cursor");
      expect(iso.fetchMock.calls).toHaveLength(0);
      expect(res.cursor).toBe("preserved-cursor");
    });
  });
});

describe("github-actions-sync — with shared fixture", () => {
  let fixture: ConnectorSyncFixture;

  beforeEach(async () => {
    fixture = createConnectorSyncFixture();
    fixture.fetchMock.install();
    await fixture.vault.set("github.pat", "github-stub-pat");
  });

  afterEach(() => {
    fixture.cleanup();
  });

  describe("HTTP request paths", () => {
    test("sends Authorization: Bearer <pat>, Accept and X-GitHub-Api-Version headers", async () => {
      seedGithubRepo(fixture.createSyncContext("github_actions"), "acme/repo-a");
      fixture.fetchMock.respond("GET", RUNS_URL_ACME_REPO_A, { workflow_runs: [] });
      await createGithubActionsSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("github_actions"),
        null,
      );
      const h = fixture.fetchMock.firstCall().headers;
      expect(h["authorization"]).toBe("Bearer github-stub-pat");
      expect(h["accept"]).toBe("application/vnd.github+json");
      expect(h["x-github-api-version"]).toBe("2022-11-28");
    });

    test("URL contains owner + repo segments and per_page=30", async () => {
      seedGithubRepo(fixture.createSyncContext("github_actions"), "acme/repo-a");
      fixture.fetchMock.respond("GET", RUNS_URL_ACME_REPO_A, { workflow_runs: [] });
      await createGithubActionsSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("github_actions"),
        null,
      );
      const url = fixture.fetchMock.firstCall().url;
      expect(url.startsWith("https://api.github.com/repos/acme/repo-a/actions/runs")).toBe(true);
      expect(url).toContain("per_page=30");
    });

    test("non-200 non-403 → 0 upserts for that repo, sibling continues", async () => {
      const syncCtx = fixture.createSyncContext("github_actions");
      seedGithubRepo(syncCtx, "acme/repo-a");
      seedGithubRepo(syncCtx, "acme/repo-b");
      fixture.fetchMock.respond("GET", RUNS_URL_ACME_REPO_A, { message: "boom" }, { status: 500 });
      const recentTs = new Date(Date.now() - 60_000).toISOString();
      fixture.fetchMock.respond("GET", RUNS_URL_ACME_REPO_B, {
        workflow_runs: [{ id: 5, created_at: recentTs, conclusion: "success" }],
      });
      const res = await createGithubActionsSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("github_actions"),
        null,
      );
      expect(res.itemsUpserted).toBe(1);
      const row = fixture.db
        .query<{ external_id: string }, []>(
          "SELECT external_id FROM item WHERE service = 'github_actions'",
        )
        .get();
      expect(row?.external_id).toBe("acme/repo-b#run-5");
    });

    test("invalid JSON from the only repo fails the run", async () => {
      seedGithubRepo(fixture.createSyncContext("github_actions"), "acme/repo-a");
      fixture.fetchMock.respondWithText("GET", RUNS_URL_ACME_REPO_A, "<html>not json</html>");
      await expect(
        createGithubActionsSyncable(ENSURE_MCP).sync(
          fixture.createSyncContext("github_actions"),
          null,
        ),
      ).rejects.toThrow("github_actions runs: the answer was not JSON");
    });

    test("a non-record root from the only repo fails the run", async () => {
      seedGithubRepo(fixture.createSyncContext("github_actions"), "acme/repo-a");
      fixture.fetchMock.respond("GET", RUNS_URL_ACME_REPO_A, [1, 2, 3]);
      await expect(
        createGithubActionsSyncable(ENSURE_MCP).sync(
          fixture.createSyncContext("github_actions"),
          null,
        ),
      ).rejects.toThrow("github_actions runs: the answer had an unexpected shape");
    });

    test("a missing workflow_runs field from the only repo fails the run", async () => {
      seedGithubRepo(fixture.createSyncContext("github_actions"), "acme/repo-a");
      fixture.fetchMock.respond("GET", RUNS_URL_ACME_REPO_A, { otherField: "value" });
      await expect(
        createGithubActionsSyncable(ENSURE_MCP).sync(
          fixture.createSyncContext("github_actions"),
          null,
        ),
      ).rejects.toThrow("github_actions runs: the answer had an unexpected shape");
    });
  });

  describe("403 rate-limit penalty", () => {
    test("403 + x-ratelimit-remaining: 0 + retry-after: 30 → rateLimiter.penalise(github, 30_000)", async () => {
      seedGithubRepo(fixture.createSyncContext("github_actions"), "acme/repo-a");
      fixture.fetchMock.respond(
        "GET",
        RUNS_URL_ACME_REPO_A,
        { message: "API rate limit exceeded" },
        {
          status: 403,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-remaining": "0",
            "retry-after": "30",
          },
        },
      );
      const penaliseSpy = spyOn(fixture.rateLimiter, "penalise");
      await expect(
        createGithubActionsSyncable(ENSURE_MCP).sync(
          fixture.createSyncContext("github_actions"),
          null,
        ),
      ).rejects.toThrow("github_actions runs: HTTP 403");
      expect(penaliseSpy).toHaveBeenCalledTimes(1);
      expect(penaliseSpy).toHaveBeenCalledWith("github", 30_000);
    });

    test("403 + x-ratelimit-remaining: 0 with missing retry-after → penalise(github, 60_000)", async () => {
      seedGithubRepo(fixture.createSyncContext("github_actions"), "acme/repo-a");
      fixture.fetchMock.respond(
        "GET",
        RUNS_URL_ACME_REPO_A,
        { message: "API rate limit exceeded" },
        {
          status: 403,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-remaining": "0",
          },
        },
      );
      const penaliseSpy = spyOn(fixture.rateLimiter, "penalise");
      await expect(
        createGithubActionsSyncable(ENSURE_MCP).sync(
          fixture.createSyncContext("github_actions"),
          null,
        ),
      ).rejects.toThrow("github_actions runs: HTTP 403");
      expect(penaliseSpy).toHaveBeenCalledTimes(1);
      expect(penaliseSpy).toHaveBeenCalledWith("github", 60_000);
    });

    test("403 + x-ratelimit-remaining: 0 + non-numeric retry-after → penalise(github, 60_000)", async () => {
      seedGithubRepo(fixture.createSyncContext("github_actions"), "acme/repo-a");
      fixture.fetchMock.respond(
        "GET",
        RUNS_URL_ACME_REPO_A,
        { message: "API rate limit exceeded" },
        {
          status: 403,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-remaining": "0",
            "retry-after": "garbage-not-a-number",
          },
        },
      );
      const penaliseSpy = spyOn(fixture.rateLimiter, "penalise");
      await expect(
        createGithubActionsSyncable(ENSURE_MCP).sync(
          fixture.createSyncContext("github_actions"),
          null,
        ),
      ).rejects.toThrow("github_actions runs: HTTP 403");
      expect(penaliseSpy).toHaveBeenCalledTimes(1);
      expect(penaliseSpy).toHaveBeenCalledWith("github", 60_000);
    });

    test("non-403 status (200) → penalise NOT called", async () => {
      seedGithubRepo(fixture.createSyncContext("github_actions"), "acme/repo-a");
      fixture.fetchMock.respond("GET", RUNS_URL_ACME_REPO_A, { workflow_runs: [] });
      const penaliseSpy = spyOn(fixture.rateLimiter, "penalise");
      await createGithubActionsSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("github_actions"),
        null,
      );
      expect(penaliseSpy).not.toHaveBeenCalled();
    });

    test("403 with x-ratelimit-remaining > 0 → penalise NOT called (regular 403, not rate-limit)", async () => {
      seedGithubRepo(fixture.createSyncContext("github_actions"), "acme/repo-a");
      fixture.fetchMock.respond(
        "GET",
        RUNS_URL_ACME_REPO_A,
        { message: "Forbidden" },
        {
          status: 403,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-remaining": "100",
          },
        },
      );
      const penaliseSpy = spyOn(fixture.rateLimiter, "penalise");
      await expect(
        createGithubActionsSyncable(ENSURE_MCP).sync(
          fixture.createSyncContext("github_actions"),
          null,
        ),
      ).rejects.toThrow("github_actions runs: HTTP 403");
      expect(penaliseSpy).not.toHaveBeenCalled();
    });
  });
});
