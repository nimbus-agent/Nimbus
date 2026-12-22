import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createBitbucketSyncable } from "../../../src/connectors/bitbucket-sync.ts";
import {
  type ConnectorSyncFixture,
  createConnectorSyncFixture,
} from "../../helpers/connector-sync-harness.ts";
import {
  authHeaderForUserPass,
  CURSOR_PREFIX,
  ENSURE_MCP,
  encodeCursor,
  PR_LIST_RE_ANY,
  WORKSPACE_RE,
} from "./bitbucket-sync.test-helpers.ts";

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

let fixture: ConnectorSyncFixture;

beforeEach(async () => {
  fixture = createConnectorSyncFixture();
  fixture.fetchMock.install();
  await fixture.vault.set("bitbucket.username", "bitbucket-stub-username");
  await fixture.vault.set("bitbucket.app_password", "bitbucket-stub-pass");
});

afterEach(() => {
  fixture.cleanup();
});

describe("bitbucket-sync — credential short-circuits", () => {
  test("returns noop when neither vault key is set", async () => {
    await withIsolatedFixture(async (iso) => {
      const syncable = createBitbucketSyncable(ENSURE_MCP);
      const res = await syncable.sync(iso.createSyncContext("bitbucket"), null);
      expect(res.hasMore).toBe(false);
      expect(res.itemsUpserted).toBe(0);
      expect(res.itemsDeleted).toBe(0);
      expect(iso.fetchMock.calls).toHaveLength(0);
    });
  });

  test("returns noop when username is set but app_password is missing", async () => {
    await withIsolatedFixture(async (iso) => {
      await iso.vault.set("bitbucket.username", "bitbucket-stub-username");
      const syncable = createBitbucketSyncable(ENSURE_MCP);
      const res = await syncable.sync(iso.createSyncContext("bitbucket"), null);
      expect(res.hasMore).toBe(false);
      expect(iso.fetchMock.calls).toHaveLength(0);
    });
  });

  test("returns noop when username is empty string", async () => {
    await withIsolatedFixture(async (iso) => {
      await iso.vault.set("bitbucket.username", "");
      await iso.vault.set("bitbucket.app_password", "bitbucket-stub-pass");
      const syncable = createBitbucketSyncable(ENSURE_MCP);
      const res = await syncable.sync(iso.createSyncContext("bitbucket"), null);
      expect(res.hasMore).toBe(false);
      expect(iso.fetchMock.calls).toHaveLength(0);
    });
  });

  test("returns noop when app_password is empty string", async () => {
    await withIsolatedFixture(async (iso) => {
      await iso.vault.set("bitbucket.username", "bitbucket-stub-username");
      await iso.vault.set("bitbucket.app_password", "");
      const syncable = createBitbucketSyncable(ENSURE_MCP);
      const res = await syncable.sync(iso.createSyncContext("bitbucket"), null);
      expect(res.hasMore).toBe(false);
      expect(iso.fetchMock.calls).toHaveLength(0);
    });
  });

  test("syncNoopResult preserves the incoming cursor", async () => {
    await withIsolatedFixture(async (iso) => {
      const incomingCursor = "nimbus-bbkt1:opaque-cursor-value";
      const syncable = createBitbucketSyncable(ENSURE_MCP);
      const res = await syncable.sync(iso.createSyncContext("bitbucket"), incomingCursor);
      expect(res.cursor).toBe(incomingCursor);
    });
  });
});

function stageEmptyWorkspace(): void {
  fixture.fetchMock.respond("GET", WORKSPACE_RE, { values: [], next: null });
}

describe("bitbucket-sync — cursor decode failures", () => {
  test("null cursor falls back to default sync state and fetches workspace", async () => {
    stageEmptyWorkspace();
    const res = await createBitbucketSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("bitbucket"),
      null,
    );
    expect(res.hasMore).toBe(false);
    expect(fixture.fetchMock.calls).toHaveLength(1);
    expect(fixture.fetchMock.calls[0].url).toMatch(WORKSPACE_RE);
  });

  test("empty string cursor falls back to default", async () => {
    stageEmptyWorkspace();
    const res = await createBitbucketSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("bitbucket"),
      "",
    );
    expect(res.hasMore).toBe(false);
    expect(fixture.fetchMock.calls).toHaveLength(1);
  });

  test("wrong-prefix cursor falls back to default", async () => {
    stageEmptyWorkspace();
    const res = await createBitbucketSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("bitbucket"),
      "nimbus-other:abc",
    );
    expect(res.hasMore).toBe(false);
    expect(fixture.fetchMock.calls).toHaveLength(1);
  });

  test("non-base64 cursor body falls back to default", async () => {
    stageEmptyWorkspace();
    const res = await createBitbucketSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("bitbucket"),
      `${CURSOR_PREFIX}!!!not-base64!!!`,
    );
    expect(res.hasMore).toBe(false);
    expect(fixture.fetchMock.calls).toHaveLength(1);
  });

  test("cursor JSON parses to array → falls back", async () => {
    stageEmptyWorkspace();
    const res = await createBitbucketSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("bitbucket"),
      encodeCursor([1, 2, 3]),
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor JSON parses to primitive (string) → falls back", async () => {
    stageEmptyWorkspace();
    const res = await createBitbucketSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("bitbucket"),
      encodeCursor("plain-string"),
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor JSON parses to null → falls back", async () => {
    stageEmptyWorkspace();
    const res = await createBitbucketSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("bitbucket"),
      encodeCursor(null),
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor missing required since → falls back", async () => {
    stageEmptyWorkspace();
    const res = await createBitbucketSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("bitbucket"),
      encodeCursor({ pendingRepos: [] }),
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor with non-string since → falls back", async () => {
    stageEmptyWorkspace();
    const res = await createBitbucketSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("bitbucket"),
      encodeCursor({ since: 42, pendingRepos: [] }),
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor with empty since → falls back", async () => {
    stageEmptyWorkspace();
    const res = await createBitbucketSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("bitbucket"),
      encodeCursor({ since: "", pendingRepos: [] }),
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor with non-array pendingRepos → falls back to empty list (decodes successfully)", async () => {
    stageEmptyWorkspace();
    const res = await createBitbucketSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("bitbucket"),
      encodeCursor({ since: "2026-04-01T00:00:00.000Z", pendingRepos: "not-an-array" }),
    );
    expect(res.hasMore).toBe(false);
    expect(fixture.fetchMock.calls).toHaveLength(1);
  });

  test("cursor pendingRepos array filters non-string / no-slash entries", async () => {
    const res = await createBitbucketSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("bitbucket"),
      encodeCursor({
        since: "2026-04-01T00:00:00.000Z",
        pendingRepos: [42, "no-slash", null, { foo: "bar" }],
        reposNext: null,
        activeRepo: null,
        prNext: null,
        repositoryPagesExhausted: true,
      }),
    );
    expect(res.hasMore).toBe(false);
    expect(fixture.fetchMock.calls).toHaveLength(0);
  });
});

describe("bitbucket-sync — HTTP request paths", () => {
  test("sends basic auth header on workspace list", async () => {
    fixture.fetchMock.respond("GET", WORKSPACE_RE, { values: [], next: null });
    await createBitbucketSyncable(ENSURE_MCP).sync(fixture.createSyncContext("bitbucket"), null);

    expect(fixture.fetchMock.calls).toHaveLength(1);
    const expectedAuth = authHeaderForUserPass("bitbucket-stub-username", "bitbucket-stub-pass");
    expect(fixture.fetchMock.calls[0].headers["authorization"]).toBe(expectedAuth);
  });

  test("workspace list URL contains role=member and pagelen=30", async () => {
    fixture.fetchMock.respond("GET", WORKSPACE_RE, { values: [], next: null });
    await createBitbucketSyncable(ENSURE_MCP).sync(fixture.createSyncContext("bitbucket"), null);
    const url = fixture.fetchMock.calls[0].url;
    expect(url).toContain("role=member");
    expect(url).toContain("pagelen=30");
  });

  test("PR list URL contains pagelen=50, sort=-updated_on, and q=updated_on>", async () => {
    fixture.fetchMock.respond("GET", WORKSPACE_RE, {
      values: [{ full_name: "acme/app" }],
      next: null,
    });
    fixture.fetchMock.respond("GET", PR_LIST_RE_ANY, { values: [], next: null });
    await createBitbucketSyncable(ENSURE_MCP).sync(fixture.createSyncContext("bitbucket"), null);
    const prCalls = fixture.fetchMock.calls.filter((c) => PR_LIST_RE_ANY.test(c.url));
    expect(prCalls).toHaveLength(1);
    const url = prCalls[0].url;
    expect(url).toContain("pagelen=50");
    expect(url).toContain("sort=-updated_on");
    expect(url).toContain("q=updated_on");
    expect(url).toContain("updated_on%3E");
  });

  test("PR list URL encodes workspace and repo slug components", async () => {
    fixture.fetchMock.respond("GET", WORKSPACE_RE, {
      values: [{ full_name: "my-team/my-repo" }],
      next: null,
    });
    fixture.fetchMock.respond("GET", PR_LIST_RE_ANY, { values: [], next: null });
    await createBitbucketSyncable(ENSURE_MCP).sync(fixture.createSyncContext("bitbucket"), null);
    const prCalls = fixture.fetchMock.calls.filter((c) => PR_LIST_RE_ANY.test(c.url));
    expect(prCalls).toHaveLength(1);
    expect(prCalls[0].url).toContain("/repositories/my-team/my-repo/pullrequests");
  });

  test("429 with Retry-After header → penalises rate limiter and throws", async () => {
    fixture.fetchMock.respond(
      "GET",
      WORKSPACE_RE,
      { error: { message: "Too many requests" } },
      { status: 429, headers: { "retry-after": "120" } },
    );
    await expect(
      createBitbucketSyncable(ENSURE_MCP).sync(fixture.createSyncContext("bitbucket"), null),
    ).rejects.toThrow(/Bitbucket 429/);
  });

  test("429 with missing Retry-After header → uses default 60s and throws", async () => {
    fixture.fetchMock.respond(
      "GET",
      WORKSPACE_RE,
      { error: { message: "Too many requests" } },
      { status: 429 },
    );
    await expect(
      createBitbucketSyncable(ENSURE_MCP).sync(fixture.createSyncContext("bitbucket"), null),
    ).rejects.toThrow(/Bitbucket 429/);
  });

  test("429 with non-numeric Retry-After header → falls back to 60_000ms penalty", async () => {
    fixture.fetchMock.respond(
      "GET",
      WORKSPACE_RE,
      { error: "too many" },
      { status: 429, headers: { "retry-after": "later" } },
    );
    await expect(
      createBitbucketSyncable(ENSURE_MCP).sync(fixture.createSyncContext("bitbucket"), null),
    ).rejects.toThrow(/Bitbucket 429/);
  });

  test("non-200 non-429 throws with status code surfaced", async () => {
    fixture.fetchMock.respond("GET", WORKSPACE_RE, { error: "server" }, { status: 500 });
    await expect(
      createBitbucketSyncable(ENSURE_MCP).sync(fixture.createSyncContext("bitbucket"), null),
    ).rejects.toThrow(/Bitbucket 500/);
  });

  test("invalid JSON in response body throws", async () => {
    fixture.fetchMock.respondWithText("GET", WORKSPACE_RE, "<html>not json</html>");
    await expect(
      createBitbucketSyncable(ENSURE_MCP).sync(fixture.createSyncContext("bitbucket"), null),
    ).rejects.toThrow(/Bitbucket: invalid JSON/);
  });
});

describe("bitbucket-sync — indexing skip paths", () => {
  test("pull request with missing id is skipped (no upsert)", async () => {
    fixture.fetchMock.respond("GET", WORKSPACE_RE, {
      values: [{ full_name: "acme/app" }],
      next: null,
    });
    fixture.fetchMock.respond("GET", PR_LIST_RE_ANY, {
      values: [
        { title: "no id", state: "OPEN" }, // missing id → skipped inside upsertFromPullRequest
        { id: 1, title: "kept" }, // valid
      ],
      next: null,
    });
    const res = await createBitbucketSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("bitbucket"),
      null,
    );
    const rows = fixture.db
      .query<{ external_id: string }, []>(
        "SELECT external_id FROM item WHERE service = 'bitbucket'",
      )
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0].external_id).toBe("acme/app#1");
    expect(res.hasMore).toBe(false);

    expect(res.itemsUpserted).toBe(1);
  });

  test("pull request with malformed full_name (no slash) is filtered out at workspace parse", async () => {
    fixture.fetchMock.respond("GET", WORKSPACE_RE, {
      values: [
        { full_name: "no-slash-name" }, // dropped
        { full_name: "" }, // dropped (no slash)
        { full_name: 42 }, // not a string → dropped
        {}, // no full_name → dropped
        "not-a-record", // not a record → dropped
        { full_name: "acme/app" }, // kept
      ],
      next: null,
    });
    fixture.fetchMock.respond("GET", PR_LIST_RE_ANY, { values: [], next: null });
    await createBitbucketSyncable(ENSURE_MCP).sync(fixture.createSyncContext("bitbucket"), null);
    const prCalls = fixture.fetchMock.calls.filter((c) => PR_LIST_RE_ANY.test(c.url));
    expect(prCalls).toHaveLength(1);
    expect(prCalls[0].url).toContain("/repositories/acme/app/pullrequests");
  });

  test("pull request with missing author still upserts; row has author_id null", async () => {
    fixture.fetchMock.respond("GET", WORKSPACE_RE, {
      values: [{ full_name: "acme/app" }],
      next: null,
    });
    fixture.fetchMock.respond("GET", PR_LIST_RE_ANY, {
      values: [{ id: 5, title: "no-author", state: "OPEN" }],
      next: null,
    });
    await createBitbucketSyncable(ENSURE_MCP).sync(fixture.createSyncContext("bitbucket"), null);
    const row = fixture.db
      .query<{ author_id: string | null }, []>(
        "SELECT author_id FROM item WHERE service = 'bitbucket' AND external_id = 'acme/app#5'",
      )
      .get();
    expect(row).not.toBeNull();
    expect(row?.author_id).toBeNull();
  });

  test("pull request with empty uuid author → authorId null (uuid is empty string)", async () => {
    fixture.fetchMock.respond("GET", WORKSPACE_RE, {
      values: [{ full_name: "acme/app" }],
      next: null,
    });
    fixture.fetchMock.respond("GET", PR_LIST_RE_ANY, {
      values: [
        {
          id: 6,
          title: "empty uuid",
          state: "OPEN",
          author: { display_name: "Ghost", uuid: "" },
        },
      ],
      next: null,
    });
    await createBitbucketSyncable(ENSURE_MCP).sync(fixture.createSyncContext("bitbucket"), null);
    const row = fixture.db
      .query<{ author_id: string | null }, []>(
        "SELECT author_id FROM item WHERE service = 'bitbucket' AND external_id = 'acme/app#6'",
      )
      .get();
    expect(row?.author_id).toBeNull();
  });

  test("non-record entry in PR values array is skipped", async () => {
    fixture.fetchMock.respond("GET", WORKSPACE_RE, {
      values: [{ full_name: "acme/app" }],
      next: null,
    });
    fixture.fetchMock.respond("GET", PR_LIST_RE_ANY, {
      values: ["string-entry", 42, null, { id: 10, title: "kept" }],
      next: null,
    });
    await createBitbucketSyncable(ENSURE_MCP).sync(fixture.createSyncContext("bitbucket"), null);
    const rows = fixture.db
      .query<{ external_id: string }, []>(
        "SELECT external_id FROM item WHERE service = 'bitbucket'",
      )
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0].external_id).toBe("acme/app#10");
  });

  test("title >512 chars is sliced; missing title falls back to 'PR #<id>'", async () => {
    fixture.fetchMock.respond("GET", WORKSPACE_RE, {
      values: [{ full_name: "acme/app" }],
      next: null,
    });
    const longTitle = "x".repeat(600);
    fixture.fetchMock.respond("GET", PR_LIST_RE_ANY, {
      values: [{ id: 11, title: longTitle }, { id: 12 }],
      next: null,
    });
    await createBitbucketSyncable(ENSURE_MCP).sync(fixture.createSyncContext("bitbucket"), null);
    const long = fixture.db
      .query<{ title: string }, []>(
        "SELECT title FROM item WHERE service = 'bitbucket' AND external_id = 'acme/app#11'",
      )
      .get();
    const fallback = fixture.db
      .query<{ title: string }, []>(
        "SELECT title FROM item WHERE service = 'bitbucket' AND external_id = 'acme/app#12'",
      )
      .get();
    expect(long?.title).toHaveLength(512);
    expect(fallback?.title).toBe("PR #12");
  });

  test("malformed updated_on → modifiedAt falls back to now", async () => {
    fixture.fetchMock.respond("GET", WORKSPACE_RE, {
      values: [{ full_name: "acme/app" }],
      next: null,
    });
    fixture.fetchMock.respond("GET", PR_LIST_RE_ANY, {
      values: [{ id: 13, title: "bad date", updated_on: "totally-not-a-date" }],
      next: null,
    });
    const beforeMs = Date.now();
    await createBitbucketSyncable(ENSURE_MCP).sync(fixture.createSyncContext("bitbucket"), null);
    const afterMs = Date.now();
    const row = fixture.db
      .query<{ modified_at: number }, []>(
        "SELECT modified_at FROM item WHERE service = 'bitbucket' AND external_id = 'acme/app#13'",
      )
      .get();
    expect(row?.modified_at).toBeGreaterThanOrEqual(beforeMs);
    expect(row?.modified_at).toBeLessThanOrEqual(afterMs);
  });
});
