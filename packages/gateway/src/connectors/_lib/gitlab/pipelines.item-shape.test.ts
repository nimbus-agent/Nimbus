import { describe, expect, test } from "bun:test";
import { type CanonicalCiRunKey, CI_RUN_EMITTED_KEYS } from "../../ci-run-meta.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  expectServiceItemCount,
  syncTestContext,
} from "../../connector-sync-test-helpers.ts";
import { gitlabPipelineMetadata, syncGitlabPipelinesForIndexedProjects } from "./pipelines.ts";
import {
  API_BASE,
  makePipeline,
  PAT,
  seedGitlabProject,
  WEB_ORIGIN,
} from "./testing/pipelines.test-helpers.ts";

describeWithFetchRestore("tryUpsertGitlabPipelineItem — item shape branches", () => {
  test("skips null / non-object item (asRecord returns undefined)", async () => {
    const db = createMemoryIndexDb();
    seedGitlabProject(db, "group/proj");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    // null element in the array
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify([null, "string-not-obj", 42]), { status: 200 }),
      )) as unknown as typeof fetch;

    const result = await syncGitlabPipelinesForIndexedProjects(
      ctx,
      PAT,
      API_BASE,
      WEB_ORIGIN,
      {},
      0,
    );

    expect(result.upserted).toBe(0);
  });

  test("skips item with no numeric id field", async () => {
    const db = createMemoryIndexDb();
    seedGitlabProject(db, "group/proj");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify([{ status: "success" }]), { status: 200 }),
      )) as unknown as typeof fetch;

    const result = await syncGitlabPipelinesForIndexedProjects(
      ctx,
      PAT,
      API_BASE,
      WEB_ORIGIN,
      {},
      0,
    );

    expect(result.upserted).toBe(0);
  });

  test("skips pipeline older than floorMs (createdMs < floorMs)", async () => {
    const db = createMemoryIndexDb();
    seedGitlabProject(db, "group/proj");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    // created 2 days ago; floor is 1 day ago → should be skipped
    const oldCreatedAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    const floorMs = Date.now() - 1 * 24 * 60 * 60 * 1000;

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify([makePipeline({ id: 9001, created_at: oldCreatedAt })]), {
          status: 200,
        }),
      )) as unknown as typeof fetch;

    const result = await syncGitlabPipelinesForIndexedProjects(
      ctx,
      PAT,
      API_BASE,
      WEB_ORIGIN,
      {},
      floorMs,
    );

    expect(result.upserted).toBe(0);
  });

  test("uses now as modifiedAt when created_at is missing (NaN branch)", async () => {
    const db = createMemoryIndexDb();
    seedGitlabProject(db, "group/proj");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    // No created_at field → createdRaw === undefined → createdMs = NaN
    // → not finite → modifiedAt = now
    const pipeline = { id: 7777, status: "running", ref: "develop", sha: "aaa" };

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify([pipeline]), { status: 200 }),
      )) as unknown as typeof fetch;

    const result = await syncGitlabPipelinesForIndexedProjects(
      ctx,
      PAT,
      API_BASE,
      WEB_ORIGIN,
      {},
      0,
    );

    expect(result.upserted).toBe(1);
    const row = db
      .prepare("SELECT modified_at FROM item WHERE service = 'gitlab' AND type = 'ci_run' LIMIT 1")
      .get() as { modified_at: number } | undefined;
    expect(row?.modified_at).toBeGreaterThan(0);
  });

  test("title uses Pipeline #id when ref is absent", async () => {
    const db = createMemoryIndexDb();
    seedGitlabProject(db, "group/proj");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    const pipeline = {
      id: 8888,
      status: "failed",
      created_at: new Date(Date.now() - 1000).toISOString(),
    };

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify([pipeline]), { status: 200 }),
      )) as unknown as typeof fetch;

    await syncGitlabPipelinesForIndexedProjects(ctx, PAT, API_BASE, WEB_ORIGIN, {}, 0);

    const row = db
      .prepare("SELECT title FROM item WHERE service = 'gitlab' AND type = 'ci_run' LIMIT 1")
      .get() as { title: string } | undefined;
    expect(row?.title).toContain("Pipeline #8888");
    expect(row?.title).toContain("failed");
  });

  test("title uses Pipeline on <ref> when ref is present", async () => {
    const db = createMemoryIndexDb();
    seedGitlabProject(db, "group/proj");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    const pipeline = {
      id: 9999,
      ref: "feature/my-branch",
      created_at: new Date(Date.now() - 1000).toISOString(),
    };

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify([pipeline]), { status: 200 }),
      )) as unknown as typeof fetch;

    await syncGitlabPipelinesForIndexedProjects(ctx, PAT, API_BASE, WEB_ORIGIN, {}, 0);

    const row = db
      .prepare("SELECT title FROM item WHERE service = 'gitlab' AND type = 'ci_run' LIMIT 1")
      .get() as { title: string } | undefined;
    expect(row?.title).toContain("Pipeline on feature/my-branch");
    // No status → just titleBase (no "— status" suffix)
    expect(row?.title).not.toContain("—");
  });

  test("title omits status suffix when status is empty string", async () => {
    const db = createMemoryIndexDb();
    seedGitlabProject(db, "group/proj");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    const pipeline = {
      id: 1234,
      ref: "main",
      status: "",
      created_at: new Date(Date.now() - 1000).toISOString(),
    };

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify([pipeline]), { status: 200 }),
      )) as unknown as typeof fetch;

    await syncGitlabPipelinesForIndexedProjects(ctx, PAT, API_BASE, WEB_ORIGIN, {}, 0);

    const row = db
      .prepare("SELECT title FROM item WHERE service = 'gitlab' AND type = 'ci_run' LIMIT 1")
      .get() as { title: string } | undefined;
    expect(row?.title).toBe("Pipeline on main");
  });

  test("canonicalUrl falls back to webOrigin+path when web_url absent", async () => {
    const db = createMemoryIndexDb();
    seedGitlabProject(db, "group/proj");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    const pipeline = {
      id: 4321,
      ref: "main",
      status: "success",
      created_at: new Date(Date.now() - 1000).toISOString(),
      // no web_url field
    };

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify([pipeline]), { status: 200 }),
      )) as unknown as typeof fetch;

    await syncGitlabPipelinesForIndexedProjects(ctx, PAT, API_BASE, WEB_ORIGIN, {}, 0);

    const row = db
      .prepare(
        "SELECT canonical_url, url FROM item WHERE service = 'gitlab' AND type = 'ci_run' LIMIT 1",
      )
      .get() as { canonical_url: string; url: string | null } | undefined;
    expect(row?.canonical_url).toContain(`${WEB_ORIGIN}/group/proj/-/pipelines/4321`);
    expect(row?.url).toBeNull(); // url column is null when web_url absent
  });

  test("truncates title exceeding 512 characters", async () => {
    const db = createMemoryIndexDb();
    seedGitlabProject(db, "group/proj");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    const longRef = "a".repeat(600);
    const pipeline = {
      id: 5555,
      ref: longRef,
      status: "pending",
      created_at: new Date(Date.now() - 1000).toISOString(),
    };

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify([pipeline]), { status: 200 }),
      )) as unknown as typeof fetch;

    await syncGitlabPipelinesForIndexedProjects(ctx, PAT, API_BASE, WEB_ORIGIN, {}, 0);

    const row = db
      .prepare("SELECT title FROM item WHERE service = 'gitlab' AND type = 'ci_run' LIMIT 1")
      .get() as { title: string } | undefined;
    expect(row?.title?.length).toBeLessThanOrEqual(512);
  });

  test("multiple pipelines: accumulates upserted count and picks highest id as maxId", async () => {
    const db = createMemoryIndexDb();
    seedGitlabProject(db, "group/proj");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    const now = Date.now();
    const pipelines = [
      makePipeline({ id: 300, created_at: new Date(now - 3000).toISOString() }),
      makePipeline({ id: 200, created_at: new Date(now - 2000).toISOString() }),
      makePipeline({ id: 100, created_at: new Date(now - 1000).toISOString() }),
    ];

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify(pipelines), { status: 200 }),
      )) as unknown as typeof fetch;

    const result = await syncGitlabPipelinesForIndexedProjects(
      ctx,
      PAT,
      API_BASE,
      WEB_ORIGIN,
      {},
      0,
    );

    expect(result.upserted).toBe(3);
    expect(result.pipelines["group/proj"]).toBe(300);
    // 1 seeded row + 3 pipelines
    expectServiceItemCount(db, "gitlab", 4);
  });

  test("break stops processing further items when id <= lastSeen", async () => {
    const db = createMemoryIndexDb();
    seedGitlabProject(db, "group/proj");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    const now = Date.now();
    const pipelines = [
      makePipeline({ id: 500, created_at: new Date(now - 5000).toISOString() }),
      // id=500 is > lastSeen=400 → upserted
      makePipeline({ id: 399, created_at: new Date(now - 3000).toISOString() }),
      // id=399 <= lastSeen=400 → break; item below should NOT be processed
      makePipeline({ id: 100, created_at: new Date(now - 1000).toISOString() }),
    ];

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify(pipelines), { status: 200 }),
      )) as unknown as typeof fetch;

    const result = await syncGitlabPipelinesForIndexedProjects(
      ctx,
      PAT,
      API_BASE,
      WEB_ORIGIN,
      { "group/proj": 400 },
      0,
    );

    expect(result.upserted).toBe(1);
    expect(result.pipelines["group/proj"]).toBe(500);
  });
});

describe("gitlabPipelineMetadata (ci_run contract)", () => {
  const row = (o: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 501,
    status: "failed",
    ref: "main",
    sha: "9f9f",
    duration: 120,
    ...o,
  });

  test("writes canonical keys from the list-endpoint shape", () => {
    const m = gitlabPipelineMetadata("acme/app", row());
    expect(m["conclusion"]).toBe("failure");
    expect(m["conclusion_raw"]).toBe("failed");
    expect(m["branch"]).toBe("main");
    expect(m["repo"]).toBe("acme/app");
    expect(m["head_sha"]).toBe("9f9f");
    expect(m["meta_v"]).toBe(1);
    expect(m["ref"]).toBe("main");
  });

  test("a pipeline the API marks as a tag pipeline has no branch", () => {
    expect("branch" in gitlabPipelineMetadata("acme/app", row({ ref: "v2.0.0", tag: true }))).toBe(
      false,
    );
  });

  test("emits exactly the keys the contract table declares", () => {
    const m = gitlabPipelineMetadata("acme/app", row());
    const canonical = Object.keys(m).filter((k) =>
      CI_RUN_EMITTED_KEYS.gitlab.has(k as CanonicalCiRunKey),
    );
    expect(new Set(canonical)).toEqual(new Set(CI_RUN_EMITTED_KEYS.gitlab));
  });
});
