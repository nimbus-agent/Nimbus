import { describe, expect, test } from "bun:test";

import { createGithubSyncable } from "../../../src/connectors/github-sync.ts";
import { RateLimitError, UnauthenticatedError } from "../../../src/sync/types.ts";
import {
  type ConnectorSyncFixture,
  createConnectorSyncFixture,
} from "../../helpers/connector-sync-harness.ts";
import {
  CURSOR_PREFIX,
  ENSURE_MCP,
  EVENTS_RE,
  setupGithubSyncTests,
  USER_URL,
} from "./github-sync.test-helpers.ts";

function encodeCursor(payload: unknown): string {
  return CURSOR_PREFIX + Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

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

const own = setupGithubSyncTests();

describe("github-sync — credential short-circuits", () => {
  test("returns noop when github.pat is not set", async () => {
    await withIsolatedFixture(async (iso) => {
      const syncable = createGithubSyncable(ENSURE_MCP);
      const res = await syncable.sync(iso.createSyncContext("github"), null);
      expect(res.hasMore).toBe(false);
      expect(res.itemsUpserted).toBe(0);
      expect(res.itemsDeleted).toBe(0);
      expect(iso.fetchMock.calls).toHaveLength(0);
    });
  });

  test("returns noop when github.pat is the empty string", async () => {
    await withIsolatedFixture(async (iso) => {
      await iso.vault.set("github.pat", "");
      const syncable = createGithubSyncable(ENSURE_MCP);
      const res = await syncable.sync(iso.createSyncContext("github"), null);
      expect(res.hasMore).toBe(false);
      expect(iso.fetchMock.calls).toHaveLength(0);
    });
  });

  test("syncNoopResult preserves the incoming cursor on credential miss", async () => {
    await withIsolatedFixture(async (iso) => {
      const incomingCursor = "nimbus-ghub1:opaque-cursor-value";
      const syncable = createGithubSyncable(ENSURE_MCP);
      const res = await syncable.sync(iso.createSyncContext("github"), incomingCursor);
      expect(res.cursor).toBe(incomingCursor);
    });
  });
});

/**
 * The /user and events calls. The "my open work" snapshot (Phase 10 MB1) adds Search requests to a
 * first sync; they are asserted in `src/connectors/github-sync.snapshot.test.ts`, not here.
 */
function syncCalls(): typeof own.fixture.fetchMock.calls {
  return own.fixture.fetchMock.calls.filter((c) => !c.url.includes("/search/issues"));
}

function stageHappyPath(): void {
  own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
  own.fixture.fetchMock.respond("GET", EVENTS_RE, [], { headers: { etag: '"e1"' } });
}

describe("github-sync — cursor decode failures", () => {
  test("null cursor falls back to default; fetches /user then events", async () => {
    stageHappyPath();
    const res = await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      null,
    );
    expect(res.hasMore).toBe(false);
    expect(syncCalls()).toHaveLength(2);
    expect(syncCalls()[0].url).toBe(USER_URL);
    expect(syncCalls()[1].url).toMatch(EVENTS_RE);
  });

  test("empty string cursor falls back to default", async () => {
    stageHappyPath();
    const res = await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      "",
    );
    expect(res.hasMore).toBe(false);
    expect(syncCalls()).toHaveLength(2);
  });

  test("wrong-prefix cursor falls back to default", async () => {
    stageHappyPath();
    const res = await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      "nimbus-other:abc",
    );
    expect(res.hasMore).toBe(false);
    expect(syncCalls()).toHaveLength(2);
  });

  test("non-base64 / garbage cursor body falls back to default", async () => {
    stageHappyPath();
    const res = await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      `${CURSOR_PREFIX}!!!not-base64!!!`,
    );
    expect(res.hasMore).toBe(false);
    expect(syncCalls()).toHaveLength(2);
  });

  test("cursor JSON parses to array → falls back", async () => {
    stageHappyPath();
    const res = await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      encodeCursor([1, 2, 3]),
    );
    expect(res.hasMore).toBe(false);
    expect(syncCalls()).toHaveLength(2);
  });

  test("cursor JSON parses to null → falls back", async () => {
    stageHappyPath();
    const res = await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      encodeCursor(null),
    );
    expect(res.hasMore).toBe(false);
    expect(syncCalls()).toHaveLength(2);
  });

  test("cursor missing login (legacy shape) re-resolves via /user", async () => {
    stageHappyPath();
    const res = await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      encodeCursor({ etag: '"legacy"' }),
    );
    expect(res.hasMore).toBe(false);
    expect(syncCalls()[0].url).toBe(USER_URL);
    expect(syncCalls()[1].url).toMatch(EVENTS_RE);
    expect(syncCalls()[1].headers["if-none-match"]).toBeUndefined();
  });
});

describe("github-sync — HTTP request paths", () => {
  test("sends Bearer Authorization header on /user and events", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond("GET", EVENTS_RE, [], { headers: { etag: '"e1"' } });
    await createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null);

    expect(syncCalls()).toHaveLength(2);
    expect(syncCalls()[0].headers["authorization"]).toBe("Bearer github-stub-pat");
    expect(syncCalls()[1].headers["authorization"]).toBe("Bearer github-stub-pat");
  });

  test("sends Accept: application/vnd.github+json on both requests", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond("GET", EVENTS_RE, [], { headers: { etag: '"e1"' } });
    await createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null);

    for (const call of syncCalls()) {
      expect(call.headers["accept"]).toBe("application/vnd.github+json");
    }
  });

  test("passes prior etag via If-None-Match on subsequent events fetch", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond("GET", EVENTS_RE, [], { headers: { etag: '"first"' } });
    const first = await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      null,
    );
    expect(first.cursor).not.toBeNull();
    if (first.cursor === null) throw new Error("expected cursor after first sync");

    own.fixture.fetchMock.respond("GET", EVENTS_RE, [], { headers: { etag: '"second"' } });
    await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      first.cursor,
    );

    const eventCalls = syncCalls().filter((c) => EVENTS_RE.test(c.url));
    expect(eventCalls).toHaveLength(2);
    expect(eventCalls[1].headers["if-none-match"]).toBe('"first"');
  });

  test("304 returns noop with preserved etag and no items", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond("GET", EVENTS_RE, [], { headers: { etag: '"keep"' } });
    const first = await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      null,
    );
    if (first.cursor === null) throw new Error("expected cursor after first sync");

    own.fixture.fetchMock.respondWithText("GET", EVENTS_RE, "", { status: 304 });
    const second = await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      first.cursor,
    );
    expect(second.itemsUpserted).toBe(0);
    expect(second.cursor).toBe(first.cursor);
  });

  test("401 on events throws UnauthenticatedError", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond("GET", EVENTS_RE, { message: "bad creds" }, { status: 401 });
    await expect(
      createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null),
    ).rejects.toBeInstanceOf(UnauthenticatedError);
  });

  test("401 on /user throws UnauthenticatedError", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { message: "bad creds" }, { status: 401 });
    await expect(
      createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null),
    ).rejects.toBeInstanceOf(UnauthenticatedError);
  });

  test("403 with x-ratelimit-remaining=0 throws RateLimitError with retry-after", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond(
      "GET",
      EVENTS_RE,
      { message: "rate limit" },
      {
        status: 403,
        headers: { "x-ratelimit-remaining": "0", "retry-after": "90" },
      },
    );
    try {
      await createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null);
      expect.unreachable();
    } catch (e: unknown) {
      expect(e).toBeInstanceOf(RateLimitError);
      const rl = e as RateLimitError;
      const delta = rl.retryAfter.getTime() - Date.now();
      expect(delta).toBeGreaterThanOrEqual(90_000 - 1000);
      expect(delta).toBeLessThanOrEqual(90_000 + 1000);
    }
  });

  test("403 with x-ratelimit-remaining > 0 is treated as non-rate-limit; falls through to !res.ok throw", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond(
      "GET",
      EVENTS_RE,
      { message: "forbidden" },
      { status: 403, headers: { "x-ratelimit-remaining": "5" } },
    );
    await expect(
      createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null),
    ).rejects.toThrow(/GitHub events 403/);
  });

  test("429 throws RateLimitError honoring retry-after", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond(
      "GET",
      EVENTS_RE,
      { message: "too many" },
      { status: 429, headers: { "retry-after": "30" } },
    );
    try {
      await createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null);
      expect.unreachable();
    } catch (e: unknown) {
      expect(e).toBeInstanceOf(RateLimitError);
      const rl = e as RateLimitError;
      const delta = rl.retryAfter.getTime() - Date.now();
      expect(delta).toBeGreaterThanOrEqual(30_000 - 1000);
      expect(delta).toBeLessThanOrEqual(30_000 + 1000);
    }
  });

  test("non-200 non-304 non-401 non-429 throws with status code surfaced", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond("GET", EVENTS_RE, { error: "server" }, { status: 500 });
    await expect(
      createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null),
    ).rejects.toThrow(/GitHub events 500/);
  });

  test("invalid JSON in events response body throws", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respondWithText("GET", EVENTS_RE, "<html>not json</html>");
    await expect(
      createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null),
    ).rejects.toThrow(/GitHub events: invalid JSON/);
  });

  test("non-array body on events response throws", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond("GET", EVENTS_RE, { not: "an-array" });
    await expect(
      createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null),
    ).rejects.toThrow(/GitHub events: expected array/);
  });

  test("/user response missing login throws", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { id: 1 });
    await expect(
      createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null),
    ).rejects.toThrow(/GitHub \/user: response missing login/);
  });

  test("/user invalid JSON throws", async () => {
    own.fixture.fetchMock.respondWithText("GET", USER_URL, "<html>not json</html>");
    await expect(
      createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null),
    ).rejects.toThrow(/GitHub \/user: invalid JSON/);
  });
});

describe("github-sync — login resolution", () => {
  test("first sync resolves login from /user before fetching events", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond("GET", EVENTS_RE, [], { headers: { etag: '"e1"' } });
    await createGithubSyncable(ENSURE_MCP).sync(own.fixture.createSyncContext("github"), null);

    expect(syncCalls()).toHaveLength(2);
    expect(syncCalls()[0].url).toBe(USER_URL);
    expect(syncCalls()[1].url).toContain("/users/octocat/events");
  });

  test("subsequent sync with cached login skips /user", async () => {
    own.fixture.fetchMock.respond("GET", USER_URL, { login: "octocat" });
    own.fixture.fetchMock.respond("GET", EVENTS_RE, [], { headers: { etag: '"e1"' } });
    const first = await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      null,
    );
    if (first.cursor === null) throw new Error("expected cursor after first sync");

    own.fixture.fetchMock.respond("GET", EVENTS_RE, [], { headers: { etag: '"e2"' } });
    await createGithubSyncable(ENSURE_MCP).sync(
      own.fixture.createSyncContext("github"),
      first.cursor,
    );

    const userCalls = syncCalls().filter((c) => c.url === USER_URL);
    expect(userCalls).toHaveLength(1);
    const eventCalls = syncCalls().filter((c) => EVENTS_RE.test(c.url));
    expect(eventCalls).toHaveLength(2);
  });
});
