import { describe, expect, test } from "bun:test";
import { createGithubSyncable } from "../../../src/connectors/github-sync.ts";
import {
  ENSURE_MCP,
  EVENTS_RE,
  setupGithubSyncTests,
  USER_URL,
} from "./github-sync.test-helpers.ts";

const own = setupGithubSyncTests();

describe("github-sync — event filtering", () => {
  test("PullRequestEvent with full payload upserts as 'pr'", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond(
      "GET",
      EVENTS_RE,
      [
        {
          id: "e1",
          type: "PullRequestEvent",
          repo: { full_name: "acme/app" },
          payload: {
            pull_request: {
              number: 9,
              title: "Fix sync",
              html_url: "https://github.com/acme/app/pull/9",
              updated_at: "2026-04-01T12:00:00Z",
              state: "open",
              user: { login: "alice" },
            },
          },
        },
      ],
      { headers: { etag: '"e1"' } },
    );
    const res = await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      null,
    );
    expect(res.itemsUpserted).toBe(1);
    const row = own.fixture.db
      .query<{ external_id: string; type: string }, []>(
        "SELECT external_id, type FROM item WHERE service = 'github'",
      )
      .get();
    expect(row?.external_id).toBe("acme/app#9");
    expect(row?.type).toBe("pr");
  });

  test("IssuesEvent without pull_request key upserts as 'issue'", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond(
      "GET",
      EVENTS_RE,
      [
        {
          id: "e2",
          type: "IssuesEvent",
          repo: { full_name: "acme/app" },
          payload: {
            issue: {
              number: 11,
              title: "Bug report",
              html_url: "https://github.com/acme/app/issues/11",
              updated_at: "2026-04-02T12:00:00Z",
              state: "open",
              user: { login: "bob" },
            },
          },
        },
      ],
      { headers: { etag: '"e2"' } },
    );
    const res = await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      null,
    );
    expect(res.itemsUpserted).toBe(1);
    const row = own.fixture.db
      .query<{ external_id: string; type: string }, []>(
        "SELECT external_id, type FROM item WHERE service = 'github'",
      )
      .get();
    expect(row?.external_id).toBe("acme/app#issue-11");
    expect(row?.type).toBe("issue");
  });

  test("PullRequestEvent with payload missing pull_request → skipped", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond(
      "GET",
      EVENTS_RE,
      [
        {
          id: "e3",
          type: "PullRequestEvent",
          repo: { full_name: "acme/app" },
          payload: {}, // no pull_request → processPullRequestPayload returns false
        },
        {
          id: "e4",
          type: "PullRequestEvent",
          repo: { full_name: "acme/app" },
          payload: {
            pull_request: { number: 20, title: "kept" },
          },
        },
      ],
      { headers: { etag: '"e3"' } },
    );
    const res = await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      null,
    );
    expect(res.itemsUpserted).toBe(1);
    const rows = own.fixture.db
      .query<{ external_id: string }, []>("SELECT external_id FROM item WHERE service = 'github'")
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0].external_id).toBe("acme/app#20");
  });

  test("PR with missing number inside pull_request is dropped at upsertPr", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond(
      "GET",
      EVENTS_RE,
      [
        {
          id: "e5",
          type: "PullRequestEvent",
          repo: { full_name: "acme/app" },
          payload: {
            pull_request: { title: "no-number" }, // missing number
          },
        },
      ],
      { headers: { etag: '"e5"' } },
    );
    await createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null);
    const rows = own.fixture.db
      .query<{ external_id: string }, []>("SELECT external_id FROM item WHERE service = 'github'")
      .all();
    expect(rows).toHaveLength(0);
  });

  test("IssuesEvent whose issue carries pull_request key is skipped (PR-masquerade defense)", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond(
      "GET",
      EVENTS_RE,
      [
        {
          id: "e6",
          type: "IssuesEvent",
          repo: { full_name: "acme/app" },
          payload: {
            issue: {
              number: 30,
              title: "masquerade",
              pull_request: { url: "https://api.github.com/repos/acme/app/pulls/30" },
            },
          },
        },
        {
          id: "e7",
          type: "IssuesEvent",
          repo: { full_name: "acme/app" },
          payload: { issue: { number: 31, title: "real issue" } },
        },
      ],
      { headers: { etag: '"e6"' } },
    );
    const res = await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      null,
    );
    expect(res.itemsUpserted).toBe(1);
    const row = own.fixture.db
      .query<{ external_id: string }, []>("SELECT external_id FROM item WHERE service = 'github'")
      .get();
    expect(row?.external_id).toBe("acme/app#issue-31");
  });

  test("event missing repo, full_name, or payload is silently dropped", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond(
      "GET",
      EVENTS_RE,
      [
        { id: "x1", type: "PullRequestEvent", payload: { pull_request: { number: 1 } } },
        {
          id: "x2",
          type: "IssuesEvent",
          repo: {},
          payload: { issue: { number: 2 } },
        },
        {
          id: "x3",
          type: "PullRequestEvent",
          repo: { full_name: "" },
          payload: { pull_request: { number: 3 } },
        },
        { id: "x4", type: "PullRequestEvent", repo: { full_name: "acme/app" } },
        "garbage",
        {
          id: "x5",
          type: "PullRequestEvent",
          repo: { full_name: "acme/app" },
          payload: { pull_request: { number: 99, title: "real" } },
        },
      ],
      { headers: { etag: '"e7"' } },
    );
    const res = await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      null,
    );
    expect(res.itemsUpserted).toBe(1);
    const row = own.fixture.db
      .query<{ external_id: string }, []>("SELECT external_id FROM item WHERE service = 'github'")
      .get();
    expect(row?.external_id).toBe("acme/app#99");
  });

  test("repo with name fallback (no full_name) is accepted", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond(
      "GET",
      EVENTS_RE,
      [
        {
          id: "e8",
          type: "PullRequestEvent",
          repo: { name: "fallback-team/fallback-repo" },
          payload: { pull_request: { number: 50, title: "fallback name" } },
        },
      ],
      { headers: { etag: '"e8"' } },
    );
    const res = await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      null,
    );
    expect(res.itemsUpserted).toBe(1);
    const row = own.fixture.db
      .query<{ external_id: string }, []>("SELECT external_id FROM item WHERE service = 'github'")
      .get();
    expect(row?.external_id).toBe("fallback-team/fallback-repo#50");
  });
});
