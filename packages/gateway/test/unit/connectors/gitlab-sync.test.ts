import { describe, expect, test } from "bun:test";

import { createGitlabSyncable } from "../../../src/connectors/gitlab-sync.ts";
import {
  type ConnectorSyncFixture,
  createConnectorSyncFixture,
} from "../../helpers/connector-sync-harness.ts";
import {
  CURSOR_PREFIX,
  decodeCursor,
  ENSURE_MCP,
  EVENTS_RE_DEFAULT,
  encodeCursor,
  PIPELINES_RE_ANY,
  seedGitlabIndexProject,
  setupGitlabSyncTests,
} from "./gitlab-sync.test-helpers.ts";

const DEFAULT_API_BASE = "https://gitlab.com/api/v4";
const EVENTS_PREFIX_DEFAULT = "https://gitlab.com/api/v4/events?";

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

const scene = setupGitlabSyncTests();

describe("gitlab-sync — credential short-circuits", () => {
  test("returns noop when gitlab.pat is not set", async () => {
    await withIsolatedFixture(async (iso) => {
      const syncable = createGitlabSyncable(ENSURE_MCP);
      const res = await syncable.sync(iso.createSyncContext("gitlab"), null);
      expect(res.hasMore).toBe(false);
      expect(res.itemsUpserted).toBe(0);
      expect(res.itemsDeleted).toBe(0);
      expect(iso.fetchMock.calls).toHaveLength(0);
    });
  });

  test("returns noop when gitlab.pat is the empty string", async () => {
    await withIsolatedFixture(async (iso) => {
      await iso.vault.set("gitlab.pat", "");
      const syncable = createGitlabSyncable(ENSURE_MCP);
      const res = await syncable.sync(iso.createSyncContext("gitlab"), null);
      expect(res.hasMore).toBe(false);
      expect(iso.fetchMock.calls).toHaveLength(0);
    });
  });

  test("api_base missing defaults to https://gitlab.com/api/v4", async () => {
    scene.fixture.fetchMock.respond("GET", EVENTS_RE_DEFAULT, []);
    await createGitlabSyncable(ENSURE_MCP).sync(scene.fixture.createSyncContext("gitlab"), null);

    const eventCalls = scene.fixture.fetchMock.calls.filter((c) =>
      c.url.startsWith(EVENTS_PREFIX_DEFAULT),
    );
    expect(eventCalls).toHaveLength(1);
    expect(eventCalls[0].url.startsWith(`${DEFAULT_API_BASE}/events?`)).toBe(true);
  });
});

function stageEmptyEvents(): void {
  scene.fixture.fetchMock.respond("GET", EVENTS_RE_DEFAULT, []);
}

describe("gitlab-sync — cursor decode", () => {
  test("v3 cursor round-trips (happy path)", async () => {
    stageEmptyEvents();
    const v3 = encodeCursor({ v: 3, after: "2026-04-01T00:00:00.000Z", page: 1, pipelines: {} });
    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      v3,
    );
    expect(res.hasMore).toBe(false);
    const eventCalls = scene.fixture.fetchMock.calls.filter((c) =>
      c.url.startsWith(EVENTS_PREFIX_DEFAULT),
    );
    expect(eventCalls).toHaveLength(1);
    expect(eventCalls[0].url).toContain("after=2026-03-30&");
  });

  test.each([
    ["v1", { after: "2026-03-15T00:00:00.000Z", page: 2 }, {}],
    [
      "v2",
      { v: 2, after: "2026-03-15T00:00:00.000Z", page: 2, pipelines: { "acme/app": 42 } },
      { "acme/app": 42 },
    ],
  ])(
    "a %s cursor walks the events again from the start, and keeps its pipelines",
    async (_n, old, pipelines) => {
      stageEmptyEvents();
      const res = await createGitlabSyncable(ENSURE_MCP).sync(
        scene.fixture.createSyncContext("gitlab"),
        encodeCursor(old),
      );
      const eventCalls = scene.fixture.fetchMock.calls.filter((c) =>
        c.url.startsWith(EVENTS_PREFIX_DEFAULT),
      );
      expect(eventCalls).toHaveLength(1);
      const start = new Date(Date.now() - 32 * 86_400_000).toISOString().slice(0, 10);
      expect(eventCalls[0].url).toContain(`after=${start}&`);
      expect(eventCalls[0].url).toContain("page=1");
      if (res.cursor === null) throw new Error("expected a cursor");
      const decoded = decodeCursor<{ v: number; pipelines: Record<string, number> }>(res.cursor);
      expect(decoded.v).toBe(3);
      expect(decoded.pipelines).toEqual(pipelines);
    },
  );

  test("null cursor falls back to default initial-since (events fetched at default base)", async () => {
    stageEmptyEvents();
    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      null,
    );
    expect(res.hasMore).toBe(false);
    const eventCalls = scene.fixture.fetchMock.calls.filter((c) =>
      c.url.startsWith(EVENTS_PREFIX_DEFAULT),
    );
    expect(eventCalls).toHaveLength(1);
    expect(eventCalls[0].url).toContain("page=1");
  });

  test("empty string cursor falls back to default", async () => {
    stageEmptyEvents();
    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      "",
    );
    expect(res.hasMore).toBe(false);
    const eventCalls = scene.fixture.fetchMock.calls.filter((c) =>
      c.url.startsWith(EVENTS_PREFIX_DEFAULT),
    );
    expect(eventCalls).toHaveLength(1);
  });

  test("wrong-prefix cursor falls back to default", async () => {
    stageEmptyEvents();
    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      "nimbus-other:abc",
    );
    expect(res.hasMore).toBe(false);
    const eventCalls = scene.fixture.fetchMock.calls.filter((c) =>
      c.url.startsWith(EVENTS_PREFIX_DEFAULT),
    );
    expect(eventCalls).toHaveLength(1);
    expect(eventCalls[0].url).toContain("page=1");
  });

  test("non-base64 / garbage cursor body falls back to default", async () => {
    stageEmptyEvents();
    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      `${CURSOR_PREFIX}!!!not-base64!!!`,
    );
    expect(res.hasMore).toBe(false);
    const eventCalls = scene.fixture.fetchMock.calls.filter((c) =>
      c.url.startsWith(EVENTS_PREFIX_DEFAULT),
    );
    expect(eventCalls).toHaveLength(1);
  });

  test("cursor JSON parses to array → falls back", async () => {
    stageEmptyEvents();
    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      encodeCursor([1, 2, 3]),
    );
    expect(res.hasMore).toBe(false);
    const eventCalls = scene.fixture.fetchMock.calls.filter((c) =>
      c.url.startsWith(EVENTS_PREFIX_DEFAULT),
    );
    expect(eventCalls).toHaveLength(1);
    expect(eventCalls[0].url).toContain("page=1");
  });

  test("v=3 with empty after → falls back to default", async () => {
    stageEmptyEvents();
    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      encodeCursor({ v: 3, after: "", page: 1, pipelines: {} }),
    );
    expect(res.hasMore).toBe(false);
    const eventCalls = scene.fixture.fetchMock.calls.filter((c) =>
      c.url.startsWith(EVENTS_PREFIX_DEFAULT),
    );
    expect(eventCalls).toHaveLength(1);
    expect(eventCalls[0].url).toContain("page=1");
  });

  test("v=3 with page < 1 → clamps to 1 (page validator)", async () => {
    stageEmptyEvents();
    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      encodeCursor({ v: 3, after: "2026-04-01T00:00:00.000Z", page: 0, pipelines: {} }),
    );
    expect(res.hasMore).toBe(false);
    const eventCalls = scene.fixture.fetchMock.calls.filter((c) =>
      c.url.startsWith(EVENTS_PREFIX_DEFAULT),
    );
    expect(eventCalls).toHaveLength(1);
    expect(eventCalls[0].url).toContain("page=1");
  });

  test("pipelines map: non-finite values are dropped, finite values preserved", async () => {
    stageEmptyEvents();
    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      encodeCursor({
        v: 3,
        after: "2026-04-01T00:00:00.000Z",
        page: 1,
        pipelines: { "acme/app": 42, "acme/bad": null },
      }),
    );
    expect(res.cursor).not.toBeNull();
    if (res.cursor === null) throw new Error("expected cursor");
    const decoded = decodeCursor<{ pipelines: Record<string, number> }>(res.cursor);
    expect(decoded.pipelines["acme/app"]).toBe(42);
    expect("acme/bad" in decoded.pipelines).toBe(false);
  });
});

describe("gitlab-sync — HTTP request paths (events)", () => {
  test("sends PRIVATE-TOKEN header on events fetch", async () => {
    scene.fixture.fetchMock.respond("GET", EVENTS_RE_DEFAULT, []);
    await createGitlabSyncable(ENSURE_MCP).sync(scene.fixture.createSyncContext("gitlab"), null);

    const eventCalls = scene.fixture.fetchMock.calls.filter((c) =>
      c.url.startsWith(EVENTS_PREFIX_DEFAULT),
    );
    expect(eventCalls).toHaveLength(1);
    expect(eventCalls[0].headers["private-token"]).toBe("gitlab-stub-pat");
  });

  test("events URL carries after, sort=asc, per_page=100, page parameters", async () => {
    scene.fixture.fetchMock.respond("GET", EVENTS_RE_DEFAULT, []);
    const v3 = encodeCursor({
      v: 3,
      after: "2026-04-01T00:00:00.000Z",
      page: 3,
      pipelines: {},
    });
    await createGitlabSyncable(ENSURE_MCP).sync(scene.fixture.createSyncContext("gitlab"), v3);

    const eventCalls = scene.fixture.fetchMock.calls.filter((c) =>
      c.url.startsWith(EVENTS_PREFIX_DEFAULT),
    );
    expect(eventCalls).toHaveLength(1);
    const url = eventCalls[0].url;
    expect(url).toContain("after=2026-03-30&");
    expect(url).toContain("sort=asc");
    expect(url).toContain("per_page=100");
    expect(url).toContain("page=3");
  });

  test("429 with retry-after header → penalises rate limiter, throws", async () => {
    scene.fixture.fetchMock.respond(
      "GET",
      EVENTS_RE_DEFAULT,
      { message: "too many" },
      { status: 429, headers: { "retry-after": "30" } },
    );
    await expect(
      createGitlabSyncable(ENSURE_MCP).sync(scene.fixture.createSyncContext("gitlab"), null),
    ).rejects.toThrow(/GitLab events 429/);
  });

  test("non-200 non-429 throws with status code surfaced", async () => {
    scene.fixture.fetchMock.respond("GET", EVENTS_RE_DEFAULT, { error: "server" }, { status: 500 });
    await expect(
      createGitlabSyncable(ENSURE_MCP).sync(scene.fixture.createSyncContext("gitlab"), null),
    ).rejects.toThrow(/GitLab events 500/);
  });

  test("invalid JSON in events response body throws", async () => {
    scene.fixture.fetchMock.respondWithText("GET", EVENTS_RE_DEFAULT, "<html>not json</html>");
    await expect(
      createGitlabSyncable(ENSURE_MCP).sync(scene.fixture.createSyncContext("gitlab"), null),
    ).rejects.toThrow(/GitLab events: invalid JSON/);
  });
});

describe("gitlab-sync — HTTP request paths (pipelines)", () => {
  test("pipelines URL has per_page=25, order_by=id, sort=desc", async () => {
    seedGitlabIndexProject(scene.fixture, "acme/app");
    scene.fixture.fetchMock.respond("GET", EVENTS_RE_DEFAULT, []);
    scene.fixture.fetchMock.respond("GET", PIPELINES_RE_ANY, []);

    await createGitlabSyncable(ENSURE_MCP).sync(scene.fixture.createSyncContext("gitlab"), null);

    const pipelineCalls = scene.fixture.fetchMock.calls.filter((c) => PIPELINES_RE_ANY.test(c.url));
    expect(pipelineCalls).toHaveLength(1);
    const url = pipelineCalls[0].url;
    expect(url).toContain("per_page=25");
    expect(url).toContain("order_by=id");
    expect(url).toContain("sort=desc");
  });

  test("project name is URL-encoded as group%2Fproject (not group/project)", async () => {
    seedGitlabIndexProject(scene.fixture, "acme/app");
    scene.fixture.fetchMock.respond("GET", EVENTS_RE_DEFAULT, []);
    scene.fixture.fetchMock.respond("GET", PIPELINES_RE_ANY, []);

    await createGitlabSyncable(ENSURE_MCP).sync(scene.fixture.createSyncContext("gitlab"), null);

    const pipelineCalls = scene.fixture.fetchMock.calls.filter((c) => PIPELINES_RE_ANY.test(c.url));
    expect(pipelineCalls).toHaveLength(1);
    expect(pipelineCalls[0].url).toContain("/projects/acme%2Fapp/pipelines?");
    expect(/\/projects\/acme\/app\/pipelines/.test(pipelineCalls[0].url)).toBe(false);
  });

  test("pipelines 429 → logs warning, does NOT throw (asymmetric handling vs events)", async () => {
    seedGitlabIndexProject(scene.fixture, "acme/app");
    scene.fixture.fetchMock.respond("GET", EVENTS_RE_DEFAULT, []);
    scene.fixture.fetchMock.respond(
      "GET",
      PIPELINES_RE_ANY,
      { error: "too many" },
      { status: 429, headers: { "retry-after": "30" } },
    );

    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      null,
    );
    expect(res.itemsUpserted).toBe(0);
    expect(res.hasMore).toBe(false);
  });

  test("pipelines invalid JSON → does NOT throw, returns zero upserts (asymmetric)", async () => {
    seedGitlabIndexProject(scene.fixture, "acme/app");
    scene.fixture.fetchMock.respond("GET", EVENTS_RE_DEFAULT, []);
    scene.fixture.fetchMock.respondWithText("GET", PIPELINES_RE_ANY, "<html>not json</html>");

    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      null,
    );
    expect(res.itemsUpserted).toBe(0);
    expect(res.hasMore).toBe(false);
  });
});
