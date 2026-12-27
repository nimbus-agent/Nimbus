import { describe, expect, test } from "bun:test";
import { createGithubSyncable } from "../../../src/connectors/github-sync.ts";
import {
  CURSOR_PREFIX,
  ENSURE_MCP,
  EVENTS_RE,
  setupGithubSyncTests,
  USER_URL,
} from "./github-sync.test-helpers.ts";

function decodeCursor<T>(cursor: string): T {
  const body = cursor.slice(CURSOR_PREFIX.length);
  return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T;
}

const own = setupGithubSyncTests();

describe("github-sync — item indexing", () => {
  test("title fallback when PR title is missing", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond(
      "GET",
      EVENTS_RE,
      [
        {
          id: "e10",
          type: "PullRequestEvent",
          repo: { full_name: "acme/app" },
          created_at: "2026-12-20T10:00:00Z",
          payload: { pull_request: { number: 7 } },
        },
        {
          id: "e11",
          type: "IssuesEvent",
          repo: { full_name: "acme/app" },
          payload: { issue: { number: 8 } },
        },
      ],
      { headers: { etag: '"t1"' } },
    );
    await createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null);
    const pr = own.fixture.db
      .query<{ title: string }, []>(
        "SELECT title FROM item WHERE service = 'github' AND external_id = 'acme/app#7'",
      )
      .get();
    const iss = own.fixture.db
      .query<{ title: string }, []>(
        "SELECT title FROM item WHERE service = 'github' AND external_id = 'acme/app#issue-8'",
      )
      .get();
    expect(pr?.title).toBe("PR #7");
    expect(iss?.title).toBe("Issue #8");
  });

  test("title >512 chars is sliced to 512 for PRs and issues", async () => {
    const longTitle = "x".repeat(600);
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond(
      "GET",
      EVENTS_RE,
      [
        {
          id: "e12",
          type: "PullRequestEvent",
          repo: { full_name: "acme/app" },
          payload: { pull_request: { number: 100, title: longTitle } },
        },
        {
          id: "e13",
          type: "IssuesEvent",
          repo: { full_name: "acme/app" },
          payload: { issue: { number: 101, title: longTitle } },
        },
      ],
      { headers: { etag: '"t2"' } },
    );
    await createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null);
    const pr = own.fixture.db
      .query<{ title: string }, []>(
        "SELECT title FROM item WHERE service = 'github' AND external_id = 'acme/app#100'",
      )
      .get();
    const iss = own.fixture.db
      .query<{ title: string }, []>(
        "SELECT title FROM item WHERE service = 'github' AND external_id = 'acme/app#issue-101'",
      )
      .get();
    expect(pr?.title).toHaveLength(512);
    expect(iss?.title).toHaveLength(512);
  });

  test("bodyPreview is truncated at 512 characters", async () => {
    const longBody = "y".repeat(900);
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond(
      "GET",
      EVENTS_RE,
      [
        {
          id: "e14",
          type: "PullRequestEvent",
          repo: { full_name: "acme/app" },
          payload: { pull_request: { number: 200, title: "big body", body: longBody } },
        },
      ],
      { headers: { etag: '"t3"' } },
    );
    await createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null);
    const row = own.fixture.db
      .query<{ body_preview: string }, []>(
        "SELECT body_preview FROM item WHERE service = 'github' AND external_id = 'acme/app#200'",
      )
      .get();
    expect(row?.body_preview).toHaveLength(512);
  });

  test("missing updated_at and created_at on a PR → modifiedAt falls back to now()", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond(
      "GET",
      EVENTS_RE,
      [
        {
          id: "e15",
          type: "PullRequestEvent",
          repo: { full_name: "acme/app" },
          payload: { pull_request: { number: 300, title: "no-timestamps" } },
        },
      ],
      { headers: { etag: '"t4"' } },
    );
    const beforeMs = Date.now();
    await createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null);
    const afterMs = Date.now();
    const row = own.fixture.db
      .query<{ modified_at: number }, []>(
        "SELECT modified_at FROM item WHERE service = 'github' AND external_id = 'acme/app#300'",
      )
      .get();
    expect(row?.modified_at).toBeGreaterThanOrEqual(beforeMs);
    expect(row?.modified_at).toBeLessThanOrEqual(afterMs);
  });

  test("malformed updated_at falls back to created_at when present", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond(
      "GET",
      EVENTS_RE,
      [
        {
          id: "e16",
          type: "PullRequestEvent",
          repo: { full_name: "acme/app" },
          payload: {
            pull_request: {
              number: 301,
              title: "fallback-created",
              updated_at: "garbage",
              created_at: "2026-04-15T08:30:00Z",
            },
          },
        },
      ],
      { headers: { etag: '"t5"' } },
    );
    await createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null);
    const row = own.fixture.db
      .query<{ modified_at: number }, []>(
        "SELECT modified_at FROM item WHERE service = 'github' AND external_id = 'acme/app#301'",
      )
      .get();
    expect(row?.modified_at).toBe(Date.parse("2026-04-15T08:30:00Z"));
  });

  test("PR with email-bearing author resolves a person row", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond(
      "GET",
      EVENTS_RE,
      [
        {
          id: "e17",
          type: "PullRequestEvent",
          repo: { full_name: "acme/app" },
          payload: {
            pull_request: {
              number: 400,
              title: "with-email",
              user: { login: "alice", email: "ALICE@Example.COM" },
            },
          },
        },
      ],
      { headers: { etag: '"t6"' } },
    );
    await createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null);
    const row = own.fixture.db
      .query<{ author_id: string | null }, []>(
        "SELECT author_id FROM item WHERE service = 'github' AND external_id = 'acme/app#400'",
      )
      .get();
    expect(row?.author_id).not.toBeNull();
  });

  test("PR without user → author_id is null", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond(
      "GET",
      EVENTS_RE,
      [
        {
          id: "e18",
          type: "PullRequestEvent",
          repo: { full_name: "acme/app" },
          payload: { pull_request: { number: 401, title: "no-user" } },
        },
      ],
      { headers: { etag: '"t7"' } },
    );
    await createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null);
    const row = own.fixture.db
      .query<{ author_id: string | null }, []>(
        "SELECT author_id FROM item WHERE service = 'github' AND external_id = 'acme/app#401'",
      )
      .get();
    expect(row?.author_id).toBeNull();
  });
});

describe("github-sync — full-cycle integration", () => {
  test("empty events array → noop with preserved etag (no items, hasMore=false)", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond("GET", EVENTS_RE, [], { headers: { etag: '"empty1"' } });
    const res = await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      null,
    );
    expect(res.itemsUpserted).toBe(0);
    expect(res.itemsDeleted).toBe(0);
    expect(res.hasMore).toBe(false);
    expect(res.cursor).not.toBeNull();
    if (res.cursor === null) throw new Error("expected cursor after empty sync");
    const decoded = decodeCursor<{ etag: string | null; login: string | null }>(res.cursor);
    expect(decoded.etag).toBe('"empty1"');
    expect(decoded.login).toBe("octocat");
  });

  test("multi-event mixed response: 1 PR + 1 issue + 1 dropped → 2 upserts, cursor advances", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond(
      "GET",
      EVENTS_RE,
      [
        {
          id: "m1",
          type: "PullRequestEvent",
          repo: { full_name: "acme/app" },
          payload: { pull_request: { number: 500, title: "pr-500" } },
        },
        {
          id: "m2",
          type: "PushEvent", // dropped
          repo: { full_name: "acme/app" },
          payload: { commits: [] },
        },
        {
          id: "m3",
          type: "IssuesEvent",
          repo: { full_name: "acme/app" },
          payload: { issue: { number: 501, title: "issue-501" } },
        },
      ],
      { headers: { etag: '"mixed1"' } },
    );
    const res = await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      null,
    );
    expect(res.itemsUpserted).toBe(2);
    const rows = own.fixture.db
      .query<{ external_id: string }, []>(
        "SELECT external_id FROM item WHERE service = 'github' ORDER BY external_id",
      )
      .all();
    expect(rows.map((r: { external_id: string }) => r.external_id)).toEqual([
      "acme/app#500",
      "acme/app#issue-501",
    ]);
    if (res.cursor === null) throw new Error("expected cursor after multi-event sync");
    const decoded = decodeCursor<{ etag: string | null; login: string | null }>(res.cursor);
    expect(decoded.etag).toBe('"mixed1"');
    expect(decoded.login).toBe("octocat");
  });

  test("notifications log records nothing — github-sync emits no notifications", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond("GET", EVENTS_RE, [], { headers: { etag: '"n1"' } });
    await createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null);
    expect(own.fixture.notifications.emitted).toHaveLength(0);
  });
});

describe("github-sync — non-event-type drops", () => {
  test("PushEvent in the response array is silently dropped", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond(
      "GET",
      EVENTS_RE,
      [
        { id: "p1", type: "PushEvent", repo: { full_name: "acme/app" }, payload: {} },
        { id: "p2", type: "PushEvent", repo: { full_name: "acme/app" }, payload: {} },
      ],
      { headers: { etag: '"push1"' } },
    );
    const res = await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      null,
    );
    expect(res.itemsUpserted).toBe(0);
    const rows = own.fixture.db
      .query<{ external_id: string }, []>("SELECT external_id FROM item WHERE service = 'github'")
      .all();
    expect(rows).toHaveLength(0);
  });

  test("mixed ForkEvent / WatchEvent / CreateEvent are dropped; surrounding PR/Issue events still process", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond(
      "GET",
      EVENTS_RE,
      [
        { id: "f1", type: "ForkEvent", repo: { full_name: "acme/app" }, payload: {} },
        {
          id: "pr1",
          type: "PullRequestEvent",
          repo: { full_name: "acme/app" },
          payload: { pull_request: { number: 700, title: "pr-700" } },
        },
        { id: "w1", type: "WatchEvent", repo: { full_name: "acme/app" }, payload: {} },
        {
          id: "iss1",
          type: "IssuesEvent",
          repo: { full_name: "acme/app" },
          payload: { issue: { number: 701, title: "issue-701" } },
        },
        { id: "c1", type: "CreateEvent", repo: { full_name: "acme/app" }, payload: {} },
      ],
      { headers: { etag: '"mix2"' } },
    );
    const res = await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      null,
    );
    expect(res.itemsUpserted).toBe(2);
    const rows = own.fixture.db
      .query<{ external_id: string; type: string }, []>(
        "SELECT external_id, type FROM item WHERE service = 'github' ORDER BY external_id",
      )
      .all();
    expect(rows).toHaveLength(2);
    expect(rows[0].external_id).toBe("acme/app#700");
    expect(rows[0].type).toBe("pr");
    expect(rows[1].external_id).toBe("acme/app#issue-701");
    expect(rows[1].type).toBe("issue");
  });
});
