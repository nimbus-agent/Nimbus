import { describe, expect, test } from "bun:test";
import { createGitlabSyncable } from "../../../src/connectors/gitlab-sync.ts";
import { requestUrl } from "../../helpers/request-url.ts";
import {
  decodeCursor,
  ENSURE_MCP,
  EVENTS_RE_DEFAULT,
  encodeCursor,
  PIPELINES_RE_ANY,
  seedGitlabIndexProject,
  setupGitlabSyncTests,
} from "./gitlab-sync.test-helpers.ts";

const scene = setupGitlabSyncTests();

describe("gitlab-sync — events branch (indexing)", () => {
  test("MergeRequestEvent with target_type=MergeRequest → upserts as 'pr'", async () => {
    scene.fixture.fetchMock.respond("GET", EVENTS_RE_DEFAULT, [
      {
        id: 101,
        action_name: "opened",
        target_iid: 4,
        target_type: "MergeRequest",
        target_title: "Add feature",
        created_at: "2026-04-01T12:00:00.000Z",
        author_username: "dev1",
        author_name: "Dev One",
        project: { path_with_namespace: "acme/app" },
      },
    ]);
    scene.fixture.fetchMock.respond("GET", PIPELINES_RE_ANY, []);

    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      null,
    );
    expect(res.itemsUpserted).toBe(1);
    const row = scene.fixture.db
      .query<{ external_id: string; type: string }, []>(
        "SELECT external_id, type FROM item WHERE service = 'gitlab'",
      )
      .get();
    expect(row?.external_id).toBe("acme/app!4");
    expect(row?.type).toBe("pr");
  });

  test("IssueEvent with target_type=Issue → upserts as 'issue'", async () => {
    scene.fixture.fetchMock.respond("GET", EVENTS_RE_DEFAULT, [
      {
        id: 102,
        action_name: "opened",
        target_iid: 7,
        target_type: "Issue",
        target_title: "Bug report",
        created_at: "2026-04-02T12:00:00.000Z",
        author_username: "dev2",
        author_name: "Dev Two",
        project: { path_with_namespace: "acme/app" },
      },
    ]);
    scene.fixture.fetchMock.respond("GET", PIPELINES_RE_ANY, []);

    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      null,
    );
    expect(res.itemsUpserted).toBe(1);
    const row = scene.fixture.db
      .query<{ external_id: string; type: string }, []>(
        "SELECT external_id, type FROM item WHERE service = 'gitlab'",
      )
      .get();
    expect(row?.external_id).toBe("acme/app#7");
    expect(row?.type).toBe("issue");
  });

  test("event missing target_iid is silently skipped", async () => {
    scene.fixture.fetchMock.respond("GET", EVENTS_RE_DEFAULT, [
      {
        id: 103,
        action_name: "opened",
        target_type: "MergeRequest",
        target_title: "no iid",
        created_at: "2026-04-01T12:00:00.000Z",
        project: { path_with_namespace: "acme/app" },
      },
      {
        id: 104,
        action_name: "opened",
        target_iid: 10,
        target_type: "MergeRequest",
        target_title: "kept",
        created_at: "2026-04-01T12:00:00.000Z",
        project: { path_with_namespace: "acme/app" },
      },
    ]);
    scene.fixture.fetchMock.respond("GET", PIPELINES_RE_ANY, []);

    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      null,
    );
    expect(res.itemsUpserted).toBe(1);
    const row = scene.fixture.db
      .query<{ external_id: string }, []>("SELECT external_id FROM item WHERE service = 'gitlab'")
      .get();
    expect(row?.external_id).toBe("acme/app!10");
  });

  test("event missing project.path_with_namespace is silently skipped", async () => {
    scene.fixture.fetchMock.respond("GET", EVENTS_RE_DEFAULT, [
      {
        id: 105,
        action_name: "opened",
        target_iid: 11,
        target_type: "MergeRequest",
        target_title: "no project path",
        created_at: "2026-04-01T12:00:00.000Z",
        // project omitted entirely
      },
      {
        id: 106,
        action_name: "opened",
        target_iid: 12,
        target_type: "MergeRequest",
        target_title: "kept",
        created_at: "2026-04-01T12:00:00.000Z",
        project: { path_with_namespace: "acme/app" },
      },
    ]);
    scene.fixture.fetchMock.respond("GET", PIPELINES_RE_ANY, []);

    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      null,
    );
    expect(res.itemsUpserted).toBe(1);
    const row = scene.fixture.db
      .query<{ external_id: string }, []>("SELECT external_id FROM item WHERE service = 'gitlab'")
      .get();
    expect(row?.external_id).toBe("acme/app!12");
  });

  test("event with unknown target_type is silently skipped", async () => {
    scene.fixture.fetchMock.respond("GET", EVENTS_RE_DEFAULT, [
      {
        id: 107,
        action_name: "opened",
        target_iid: 13,
        target_type: "WikiPage", // not handled
        target_title: "unknown type",
        created_at: "2026-04-01T12:00:00.000Z",
        project: { path_with_namespace: "acme/app" },
      },
    ]);
    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      null,
    );
    expect(res.itemsUpserted).toBe(0);
    const rows = scene.fixture.db
      .query<{ external_id: string }, []>("SELECT external_id FROM item WHERE service = 'gitlab'")
      .all();
    expect(rows).toHaveLength(0);
  });
});

describe("gitlab-sync — pipelines branch (indexing)", () => {
  test("pipeline with id > lastSeen → upserted as 'ci_run' with metadata", async () => {
    seedGitlabIndexProject(scene.fixture, "acme/app");
    scene.fixture.fetchMock.respond("GET", EVENTS_RE_DEFAULT, []);
    scene.fixture.fetchMock.respond("GET", PIPELINES_RE_ANY, [
      {
        id: 555,
        status: "success",
        ref: "main",
        web_url: "https://gitlab.com/acme/app/-/pipelines/555",
        duration: 120,
        sha: "deadbeef",
        created_at: new Date(Date.now() - 60 * 1000).toISOString(),
      },
    ]);

    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      null,
    );
    expect(res.itemsUpserted).toBe(1);
    const row = scene.fixture.db
      .query<{ external_id: string; type: string; metadata: string }, []>(
        "SELECT external_id, type, metadata FROM item WHERE service = 'gitlab' AND type = 'ci_run'",
      )
      .get();
    expect(row?.external_id).toBe("acme/app#pipeline-555");
    expect(row?.type).toBe("ci_run");
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["status"]).toBe("success");
    expect(meta["ref"]).toBe("main");
    expect(meta["duration"]).toBe(120);
    expect(meta["sha"]).toBe("deadbeef");
    expect(meta["pipelineId"]).toBe(555);
    expect(meta["project"]).toBe("acme/app");
  });

  test("a seen pipeline (id <= lastSeen, not running) is skipped; later items on the page are still scanned", async () => {
    seedGitlabIndexProject(scene.fixture, "acme/app");
    scene.fixture.fetchMock.respond("GET", EVENTS_RE_DEFAULT, []);
    scene.fixture.fetchMock.respond("GET", PIPELINES_RE_ANY, [
      {
        id: 101,
        status: "success",
        ref: "main",
        created_at: new Date(Date.now() - 60 * 1000).toISOString(),
      },
      {
        id: 50,
        status: "success",
        ref: "main",
        created_at: new Date(Date.now() - 120 * 1000).toISOString(),
      },
      {
        id: 200, // still scanned: a seen pipeline is skipped, not a loop break
        status: "success",
        ref: "main",
        created_at: new Date(Date.now() - 30 * 1000).toISOString(),
      },
    ]);

    const v2 = encodeCursor({
      v: 2,
      after: "2026-04-01T00:00:00.000Z",
      page: 1,
      pipelines: { "acme/app": 100 },
    });
    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      v2,
    );
    expect(res.itemsUpserted).toBe(2);
    const rows = scene.fixture.db
      .query<{ external_id: string }, []>(
        "SELECT external_id FROM item WHERE service = 'gitlab' AND type = 'ci_run' ORDER BY external_id",
      )
      .all();
    expect(rows.map((r) => r.external_id)).toEqual([
      "acme/app#pipeline-101",
      "acme/app#pipeline-200",
    ]);
  });

  test("pipeline with created_at < floor is skipped (time-window guard)", async () => {
    seedGitlabIndexProject(scene.fixture, "acme/app");
    scene.fixture.fetchMock.respond("GET", EVENTS_RE_DEFAULT, []);
    const longAgoIso = new Date(Date.now() - 90 * 86_400_000).toISOString();
    scene.fixture.fetchMock.respond("GET", PIPELINES_RE_ANY, [
      {
        id: 600,
        status: "success",
        ref: "main",
        created_at: longAgoIso,
      },
    ]);

    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      null,
    );
    expect(res.itemsUpserted).toBe(0);
    const rows = scene.fixture.db
      .query<{ external_id: string }, []>(
        "SELECT external_id FROM item WHERE service = 'gitlab' AND type = 'ci_run'",
      )
      .all();
    expect(rows).toHaveLength(0);
  });

  test("pipeline metadata includes status, ref, duration, sha — null when source field missing", async () => {
    seedGitlabIndexProject(scene.fixture, "acme/app");
    scene.fixture.fetchMock.respond("GET", EVENTS_RE_DEFAULT, []);
    scene.fixture.fetchMock.respond("GET", PIPELINES_RE_ANY, [
      {
        id: 777,
        ref: "feature/branch",
        sha: "abc123",
        created_at: new Date(Date.now() - 60 * 1000).toISOString(),
      },
    ]);
    await createGitlabSyncable(ENSURE_MCP).sync(scene.fixture.createSyncContext("gitlab"), null);
    const row = scene.fixture.db
      .query<{ metadata: string }, []>(
        "SELECT metadata FROM item WHERE service = 'gitlab' AND external_id = 'acme/app#pipeline-777'",
      )
      .get();
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["ref"]).toBe("feature/branch");
    expect(meta["sha"]).toBe("abc123");
    expect(meta["status"]).toBeNull();
    expect(meta["duration"]).toBeNull();
  });

  test("per-project lastPipelineId watermark advances in returned cursor on success", async () => {
    seedGitlabIndexProject(scene.fixture, "acme/app");
    scene.fixture.fetchMock.respond("GET", EVENTS_RE_DEFAULT, []);
    scene.fixture.fetchMock.respond("GET", PIPELINES_RE_ANY, [
      {
        id: 901,
        status: "success",
        ref: "main",
        created_at: new Date(Date.now() - 60 * 1000).toISOString(),
      },
      {
        id: 905,
        status: "success",
        ref: "main",
        created_at: new Date(Date.now() - 50 * 1000).toISOString(),
      },
    ]);

    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      null,
    );
    expect(res.cursor).not.toBeNull();
    if (res.cursor === null) throw new Error("expected cursor");
    const decoded = decodeCursor<{ pipelines: Record<string, number> }>(res.cursor);
    expect(decoded.pipelines["acme/app"]).toBe(905);
  });
});

describe("gitlab-sync — phase machine + cycle", () => {
  test("one cycle: events + pipelines merged into single result", async () => {
    seedGitlabIndexProject(scene.fixture, "acme/app");
    scene.fixture.fetchMock.respond("GET", EVENTS_RE_DEFAULT, [
      {
        id: 1,
        action_name: "opened",
        target_iid: 100,
        target_type: "MergeRequest",
        target_title: "Feature MR",
        created_at: "2026-04-10T12:00:00.000Z",
        project: { path_with_namespace: "acme/app" },
      },
    ]);
    scene.fixture.fetchMock.respond("GET", PIPELINES_RE_ANY, [
      {
        id: 1001,
        status: "success",
        ref: "main",
        created_at: new Date(Date.now() - 60 * 1000).toISOString(),
      },
      {
        id: 1002,
        status: "running",
        ref: "main",
        created_at: new Date(Date.now() - 30 * 1000).toISOString(),
      },
    ]);

    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      null,
    );
    expect(res.itemsUpserted).toBe(3);
    expect(res.hasMore).toBe(false);
    expect(res.bytesTransferred).toBeGreaterThan(0);
  });

  test("events x-next-page header advances page across multi-page events fetch", async () => {
    let pageCalls = 0;
    let pipelineCalls = 0;
    scene.fixture.fetchMock.restore();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input: string | URL | Request): Promise<Response> => {
      const u = requestUrl(input);
      if (/[&?]page=1(&|$)/.test(u) && /\/events\?/.test(u)) {
        pageCalls += 1;
        return new Response(
          JSON.stringify([
            {
              id: 1,
              action_name: "opened",
              target_iid: 1,
              target_type: "MergeRequest",
              target_title: "p1",
              created_at: "2026-04-10T12:00:00.000Z",
              project: { path_with_namespace: "acme/app" },
            },
          ]),
          { status: 200, headers: { "x-next-page": "2" } },
        );
      }
      if (/[&?]page=2(&|$)/.test(u) && /\/events\?/.test(u)) {
        pageCalls += 1;
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (PIPELINES_RE_ANY.test(u)) {
        pipelineCalls += 1;
        return new Response(JSON.stringify([]), { status: 200 });
      }
      throw new Error(`unexpected request: ${u}`);
    };

    try {
      const res = await createGitlabSyncable(ENSURE_MCP).sync(
        scene.fixture.createSyncContext("gitlab"),
        null,
      );
      expect(res.itemsUpserted).toBe(1);
      expect(pageCalls).toBe(2);
      expect(pipelineCalls).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("all events drained AND all projects covered → returns hasMore=false", async () => {
    seedGitlabIndexProject(scene.fixture, "acme/app");
    scene.fixture.fetchMock.respond("GET", EVENTS_RE_DEFAULT, []);
    scene.fixture.fetchMock.respond("GET", PIPELINES_RE_ANY, []);

    const res = await createGitlabSyncable(ENSURE_MCP).sync(
      scene.fixture.createSyncContext("gitlab"),
      null,
    );
    expect(res.hasMore).toBe(false);
    expect(res.itemsUpserted).toBe(0);
    expect(res.itemsDeleted).toBe(0);
    expect(scene.fixture.notifications.emitted).toHaveLength(0);
  });
});
