import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createCircleciSyncable } from "../../../src/connectors/circleci-sync.ts";
import type { SyncContext } from "../../../src/sync/types.ts";
import {
  type ConnectorSyncFixture,
  createConnectorSyncFixture,
} from "../../helpers/connector-sync-harness.ts";
import {
  decodeCursorJson,
  ENSURE_MCP,
  encodeCursor,
  PIPELINES_URL_ACME_REPO_A,
  PIPELINES_URL_ACME_REPO_B,
  seedGithubRepo,
} from "./circleci-sync.test-helpers.ts";

const PIPELINES_URL_RE =
  /^https:\/\/circleci\.com\/api\/v2\/project\/[^/]+\/[^/]+\/[^/]+\/pipeline$/;

async function withIsolatedFixture(
  fn: (fixture: ConnectorSyncFixture) => Promise<void>,
): Promise<void> {
  const isolated = createConnectorSyncFixture();
  isolated.fetchMock.install();
  try {
    await fn(isolated);
  } finally {
    isolated.cleanup();
  }
}

describe("circleci-sync — credential short-circuits", () => {
  test("returns noop when api_token vault key is missing", async () => {
    await withIsolatedFixture(async (iso) => {
      seedGithubRepo(iso.createSyncContext("circleci"), "acme/repo-a");
      const syncable = createCircleciSyncable(ENSURE_MCP);
      const res = await syncable.sync(iso.createSyncContext("circleci"), null);
      expect(res.itemsUpserted).toBe(0);
      expect(res.hasMore).toBe(false);
      expect(iso.fetchMock.calls).toHaveLength(0);
      expect(res.cursor).toBeNull();
    });
  });

  test("returns noop when api_token is empty string", async () => {
    await withIsolatedFixture(async (iso) => {
      await iso.vault.set("circleci.api_token", "");
      seedGithubRepo(iso.createSyncContext("circleci"), "acme/repo-a");
      const syncable = createCircleciSyncable(ENSURE_MCP);
      const res = await syncable.sync(iso.createSyncContext("circleci"), null);
      expect(iso.fetchMock.calls).toHaveLength(0);
      expect(res.itemsUpserted).toBe(0);
    });
  });

  test("returns noop when api_token is whitespace-only", async () => {
    await withIsolatedFixture(async (iso) => {
      await iso.vault.set("circleci.api_token", "   ");
      seedGithubRepo(iso.createSyncContext("circleci"), "acme/repo-a");
      const syncable = createCircleciSyncable(ENSURE_MCP);
      await syncable.sync(iso.createSyncContext("circleci"), null);
      expect(iso.fetchMock.calls).toHaveLength(0);
    });
  });

  test("returns noop when no github repos are indexed (even with valid token)", async () => {
    await withIsolatedFixture(async (iso) => {
      await iso.vault.set("circleci.api_token", "circleci-stub-token");
      const syncable = createCircleciSyncable(ENSURE_MCP);
      const res = await syncable.sync(iso.createSyncContext("circleci"), "preserved-cursor");
      expect(iso.fetchMock.calls).toHaveLength(0);
      expect(res.cursor).toBe("preserved-cursor");
    });
  });
});

describe("circleci-sync — GitHub Enterprise Server repos never reach circleci.com", () => {
  function seedGhesRepo(ctx: SyncContext, fullName: string): void {
    const now = Date.now();
    ctx.upsertItem({
      service: "github",
      type: "repository",
      externalId: `repo:${fullName}`,
      title: fullName,
      bodyPreview: "",
      url: `https://ghe.example.com/${fullName}`,
      canonicalUrl: null,
      modifiedAt: now,
      authorId: null,
      metadata: { repo: fullName },
      pinned: false,
      syncedAt: now,
    });
  }

  test("with GHES items beside github.com items, only the github.com repo is requested", async () => {
    await withIsolatedFixture(async (iso) => {
      await iso.vault.set("circleci.api_token", "circleci-stub-token");
      await iso.vault.set("github.api_base", "https://ghe.example.com/api/v3");
      seedGithubRepo(iso.createSyncContext("circleci"), "acme/repo-a");
      seedGhesRepo(iso.createSyncContext("circleci"), "corp/internal-app");
      iso.fetchMock.respond("GET", PIPELINES_URL_ACME_REPO_A, { items: [] });
      await createCircleciSyncable(ENSURE_MCP).sync(iso.createSyncContext("circleci"), null);
      expect(iso.fetchMock.calls.map((c) => c.url)).toEqual([PIPELINES_URL_ACME_REPO_A]);
    });
  });

  test("with only GHES items indexed, circleci makes no request and keeps its cursor", async () => {
    await withIsolatedFixture(async (iso) => {
      await iso.vault.set("circleci.api_token", "circleci-stub-token");
      seedGhesRepo(iso.createSyncContext("circleci"), "corp/internal-app");
      const res = await createCircleciSyncable(ENSURE_MCP).sync(
        iso.createSyncContext("circleci"),
        "preserved-cursor",
      );
      expect(iso.fetchMock.calls).toHaveLength(0);
      expect(res.cursor).toBe("preserved-cursor");
    });
  });
});

describe("circleci-sync — with shared fixture", () => {
  let fixture: ConnectorSyncFixture;

  beforeEach(async () => {
    fixture = createConnectorSyncFixture();
    fixture.fetchMock.install();
    await fixture.vault.set("circleci.api_token", "circleci-stub-token");
  });

  afterEach(() => {
    fixture.cleanup();
  });

  describe("HTTP request paths", () => {
    test("sends Circle-Token header on pipelines URL", async () => {
      seedGithubRepo(fixture.createSyncContext("circleci"), "acme/repo-a");
      fixture.fetchMock.respond("GET", PIPELINES_URL_ACME_REPO_A, { items: [] });
      await createCircleciSyncable(ENSURE_MCP).sync(fixture.createSyncContext("circleci"), null);
      expect(fixture.fetchMock.firstCall().headers["circle-token"]).toBe("circleci-stub-token");
    });

    test("sends Accept: application/json on pipelines URL", async () => {
      seedGithubRepo(fixture.createSyncContext("circleci"), "acme/repo-a");
      fixture.fetchMock.respond("GET", PIPELINES_URL_ACME_REPO_A, { items: [] });
      await createCircleciSyncable(ENSURE_MCP).sync(fixture.createSyncContext("circleci"), null);
      expect(fixture.fetchMock.firstCall().headers["accept"]).toBe("application/json");
    });

    test("URL contains correctly slug-encoded gh/<owner>/<repo>", async () => {
      seedGithubRepo(fixture.createSyncContext("circleci"), "acme-org/repo.name");
      fixture.fetchMock.respond("GET", PIPELINES_URL_RE, { items: [] });
      await createCircleciSyncable(ENSURE_MCP).sync(fixture.createSyncContext("circleci"), null);
      expect(fixture.fetchMock.firstCall().url).toBe(
        "https://circleci.com/api/v2/project/gh/acme-org/repo.name/pipeline",
      );
    });

    test("5xx for one repo → 0 upserts for that repo, sibling repo continues", async () => {
      const syncCtx = fixture.createSyncContext("circleci");
      seedGithubRepo(syncCtx, "acme/repo-a");
      seedGithubRepo(syncCtx, "acme/repo-b");
      fixture.fetchMock.respond(
        "GET",
        PIPELINES_URL_ACME_REPO_A,
        { error: "boom" },
        { status: 500 },
      );
      const recentTs = new Date(Date.now() - 60_000).toISOString();
      fixture.fetchMock.respond("GET", PIPELINES_URL_ACME_REPO_B, {
        items: [{ number: 5, created_at: recentTs, state: "success" }],
      });
      const res = await createCircleciSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("circleci"),
        null,
      );
      expect(res.itemsUpserted).toBe(1);
      const row = fixture.db
        .query<{ external_id: string }, []>(
          "SELECT external_id FROM item WHERE service = 'circleci'",
        )
        .get();
      expect(row?.external_id).toBe("gh/acme/repo-b#p5");
    });

    test("invalid JSON for one repo → bails for that repo (0 upserts)", async () => {
      seedGithubRepo(fixture.createSyncContext("circleci"), "acme/repo-a");
      fixture.fetchMock.respondWithText("GET", PIPELINES_URL_ACME_REPO_A, "<html>not json</html>");
      const res = await createCircleciSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("circleci"),
        null,
      );
      expect(res.itemsUpserted).toBe(0);
      expect(res.cursor).not.toBeNull();
    });

    test("non-array `items` field → bails for that repo (0 upserts)", async () => {
      seedGithubRepo(fixture.createSyncContext("circleci"), "acme/repo-a");
      fixture.fetchMock.respond("GET", PIPELINES_URL_ACME_REPO_A, { items: "not-an-array" });
      const res = await createCircleciSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("circleci"),
        null,
      );
      expect(res.itemsUpserted).toBe(0);
    });
  });

  describe("cursor decode", () => {
    test("null cursor → starts fresh with empty projects map", async () => {
      seedGithubRepo(fixture.createSyncContext("circleci"), "acme/repo-a");
      fixture.fetchMock.respond("GET", PIPELINES_URL_ACME_REPO_A, { items: [] });
      const res = await createCircleciSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("circleci"),
        null,
      );
      expect(res.cursor).not.toBeNull();
      const decoded = decodeCursorJson(res.cursor!) as { projects: Record<string, number> };
      expect(decoded.projects).toEqual({ "gh/acme/repo-a": 0 });
    });

    test("wrong-prefix cursor → starts fresh", async () => {
      seedGithubRepo(fixture.createSyncContext("circleci"), "acme/repo-a");
      fixture.fetchMock.respond("GET", PIPELINES_URL_ACME_REPO_A, { items: [] });
      const res = await createCircleciSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("circleci"),
        "nimbus-other:abc",
      );
      const decoded = decodeCursorJson(res.cursor!) as { projects: Record<string, number> };
      expect(decoded.projects).toEqual({ "gh/acme/repo-a": 0 });
    });

    test("non-record cursor payload → starts fresh", async () => {
      seedGithubRepo(fixture.createSyncContext("circleci"), "acme/repo-a");
      fixture.fetchMock.respond("GET", PIPELINES_URL_ACME_REPO_A, { items: [] });
      const res = await createCircleciSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("circleci"),
        encodeCursor([1, 2, 3]),
      );
      const decoded = decodeCursorJson(res.cursor!) as { projects: Record<string, number> };
      expect(decoded.projects).toEqual({ "gh/acme/repo-a": 0 });
    });

    test("non-object `projects` field → falls back to empty projects map", async () => {
      seedGithubRepo(fixture.createSyncContext("circleci"), "acme/repo-a");
      fixture.fetchMock.respond("GET", PIPELINES_URL_ACME_REPO_A, { items: [] });
      const res = await createCircleciSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("circleci"),
        encodeCursor({ projects: "not-a-record" }),
      );
      const decoded = decodeCursorJson(res.cursor!) as { projects: Record<string, number> };
      expect(decoded.projects).toEqual({ "gh/acme/repo-a": 0 });
    });
  });
});
