import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  expectServiceItemCount,
  type SyncTestFetchParams,
  syncTestContext,
  urlFromFetchInput,
} from "../../connector-sync-test-helpers.ts";
import { syncGitlabPipelinesForIndexedProjects } from "./pipelines.ts";
import {
  API_BASE,
  makePipeline,
  PAT,
  seedGitlabProject,
  WEB_ORIGIN,
} from "./testing/pipelines.test-helpers.ts";

function makePipelineResponse(pipelines: unknown[]): Response {
  return new Response(JSON.stringify(pipelines), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

// ---------------------------------------------------------------------------
// describeWithFetchRestore suites
// ---------------------------------------------------------------------------

describeWithFetchRestore("syncGitlabPipelinesForIndexedProjects — no projects", () => {
  test("returns empty result when no gitlab projects in index", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({});
    const ctx = syncTestContext(db, vault, "gitlab");

    // fetch should never be called
    globalThis.fetch = (() => {
      throw new Error("fetch should not be called when no projects");
    }) as unknown as typeof fetch;

    const result = await syncGitlabPipelinesForIndexedProjects(
      ctx,
      PAT,
      API_BASE,
      WEB_ORIGIN,
      {},
      0,
    );

    expect(result.upserted).toBe(0);
    expect(result.bytes).toBe(0);
    expect(result.pipelines).toEqual({});
  });
});

describeWithFetchRestore("syncGitlabPipelinesForIndexedProjects — happy path", () => {
  test("upserts pipelines and updates cursor", async () => {
    const db = createMemoryIndexDb();
    seedGitlabProject(db, "group/proj");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      expect(u).toContain("/projects/group%2Fproj/pipelines");
      return makePipelineResponse([makePipeline({ id: 2001 })]);
    }) as typeof fetch;

    const result = await syncGitlabPipelinesForIndexedProjects(
      ctx,
      PAT,
      API_BASE,
      WEB_ORIGIN,
      {},
      0,
    );

    expect(result.upserted).toBe(1);
    expect(result.bytes).toBeGreaterThan(0);
    expect(result.pipelines["group/proj"]).toBe(2001);
    expectServiceItemCount(db, "gitlab", 2); // 1 seeded MR + 1 pipeline
  });

  test("respects existing pipeline cursor — skips pipelines with id <= lastSeen", async () => {
    const db = createMemoryIndexDb();
    seedGitlabProject(db, "group/proj");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    globalThis.fetch = (() =>
      Promise.resolve(
        makePipelineResponse([makePipeline({ id: 500 })]),
      )) as unknown as typeof fetch;

    const result = await syncGitlabPipelinesForIndexedProjects(
      ctx,
      PAT,
      API_BASE,
      WEB_ORIGIN,
      { "group/proj": 500 }, // lastSeen = 500 → id 500 <= 500 → break
      0,
    );

    expect(result.upserted).toBe(0);
    expect(result.pipelines["group/proj"]).toBe(500);
  });

  test("cursor defaults to 0 for projects not in pipelineCursor (??0 branch)", async () => {
    const db = createMemoryIndexDb();
    seedGitlabProject(db, "group/new-proj");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    globalThis.fetch = (() =>
      Promise.resolve(
        makePipelineResponse([makePipeline({ id: 300 })]),
      )) as unknown as typeof fetch;

    // pass an empty cursor — group/new-proj is absent → next["group/new-proj"] ?? 0
    const result = await syncGitlabPipelinesForIndexedProjects(
      ctx,
      PAT,
      API_BASE,
      WEB_ORIGIN,
      {}, // no entry for group/new-proj
      0,
    );

    expect(result.upserted).toBe(1);
    expect(result.pipelines["group/new-proj"]).toBe(300);
  });
});

describeWithFetchRestore("syncGitlabPipelinesForIndexedProjects — MAX project cap", () => {
  test("processes at most 15 projects (MAX_PIPELINE_PROJECTS_PER_SYNC)", async () => {
    const db = createMemoryIndexDb();
    // Seed 17 distinct projects
    for (let i = 1; i <= 17; i++) {
      seedGitlabProject(db, `group/p${i}`, `group/p${i}#mr-1`);
    }
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    let fetchCount = 0;
    globalThis.fetch = (() => {
      fetchCount += 1;
      return Promise.resolve(makePipelineResponse([]));
    }) as unknown as typeof fetch;

    await syncGitlabPipelinesForIndexedProjects(ctx, PAT, API_BASE, WEB_ORIGIN, {}, 0);

    // Should have made exactly 15 fetch calls, not 17
    expect(fetchCount).toBe(15);
  });
});

describeWithFetchRestore("listGitlabProjectsFromIndex — project deduplication", () => {
  test("deduplicates projects with the same path", async () => {
    const db = createMemoryIndexDb();
    // Insert two rows with the same project path
    seedGitlabProject(db, "group/dup", "group/dup#mr-1");
    seedGitlabProject(db, "group/dup", "group/dup#mr-2");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    let fetchCount = 0;
    globalThis.fetch = (() => {
      fetchCount += 1;
      return Promise.resolve(makePipelineResponse([]));
    }) as unknown as typeof fetch;

    await syncGitlabPipelinesForIndexedProjects(ctx, PAT, API_BASE, WEB_ORIGIN, {}, 0);

    // Duplicate project → only 1 fetch call
    expect(fetchCount).toBe(1);
  });

  test("ignores rows where project metadata is null or empty", async () => {
    const db = createMemoryIndexDb();
    const now = Date.now();
    // Row with null project
    db.run(
      `INSERT OR REPLACE INTO item
         (id, service, type, external_id, title, body_preview, url, canonical_url,
          modified_at, author_id, metadata, synced_at, pinned)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        "gitlab:nullproj#mr-1",
        "gitlab",
        "mr",
        "nullproj#mr-1",
        "title",
        "",
        null,
        null,
        now,
        null,
        JSON.stringify({ project: null }),
        now,
        0,
      ],
    );
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    let fetchCount = 0;
    globalThis.fetch = (() => {
      fetchCount += 1;
      return Promise.resolve(makePipelineResponse([]));
    }) as unknown as typeof fetch;

    await syncGitlabPipelinesForIndexedProjects(ctx, PAT, API_BASE, WEB_ORIGIN, {}, 0);

    // null project → SQL WHERE filters it → no fetches
    expect(fetchCount).toBe(0);
  });
});

describeWithFetchRestore("multiple projects — bytes accumulate", () => {
  test("accumulates bytes across multiple project syncs", async () => {
    const db = createMemoryIndexDb();
    seedGitlabProject(db, "group/a", "group/a#mr-1");
    seedGitlabProject(db, "group/b", "group/b#mr-1");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("group%2Fa")) {
        return new Response(JSON.stringify([makePipeline({ id: 10 })]), { status: 200 });
      }
      return new Response(JSON.stringify([makePipeline({ id: 20 })]), { status: 200 });
    }) as typeof fetch;

    const result = await syncGitlabPipelinesForIndexedProjects(
      ctx,
      PAT,
      API_BASE,
      WEB_ORIGIN,
      {},
      0,
    );

    expect(result.bytes).toBeGreaterThan(0);
    expect(result.upserted).toBe(2);
  });
});

describeWithFetchRestore(
  "syncGitlabPipelinesForIndexedProjects — refresh of a running pipeline",
  () => {
    test("a pipeline stored as running is re-written when the same list shows it failed", async () => {
      const db = createMemoryIndexDb();
      seedGitlabProject(db, "group/proj");
      const ctx = syncTestContext(db, createStubVault({}), "gitlab");
      let requests = 0;
      let status = "running";
      globalThis.fetch = (async (): Promise<Response> => {
        requests += 1;
        return makePipelineResponse([
          makePipeline({ id: 3002, status: "success" }),
          makePipeline({ id: 3001, status }),
        ]);
      }) as unknown as typeof fetch;
      const conclusionOf = (id: number): unknown =>
        JSON.parse(
          (
            db
              .query("SELECT metadata FROM item WHERE external_id = ?")
              .get(`group/proj#pipeline-${String(id)}`) as { metadata: string }
          ).metadata,
        ).conclusion;

      const first = await syncGitlabPipelinesForIndexedProjects(
        ctx,
        PAT,
        API_BASE,
        WEB_ORIGIN,
        {},
        0,
      );
      expect(conclusionOf(3001)).toBe("running");
      const requestsFirst = requests;

      // Cursor is already at 3002, so BOTH pipelines are at or below it; only 3001 is unfinished.
      status = "failed";
      const second = await syncGitlabPipelinesForIndexedProjects(
        ctx,
        PAT,
        API_BASE,
        WEB_ORIGIN,
        first.pipelines,
        0,
      );

      expect(second.upserted).toBe(1);
      expect(conclusionOf(3001)).toBe("failure");
      expect(second.pipelines["group/proj"]).toBe(3002);
      expect(requests - requestsFirst).toBe(requestsFirst);
    });
  },
);
