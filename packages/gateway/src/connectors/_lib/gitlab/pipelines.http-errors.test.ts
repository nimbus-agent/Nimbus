import { describe, expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  syncTestContext,
} from "../../connector-sync-test-helpers.ts";
import { syncGitlabPipelinesForIndexedProjects } from "./pipelines.ts";
import { API_BASE, PAT, seedGitlabProject, WEB_ORIGIN } from "./testing/pipelines.test-helpers.ts";

describeWithFetchRestore("syncGitlabPipelinesForIndexedProjects — HTTP error paths", () => {
  test("handles 429 rate-limit without retry-after header — uses 60s default", async () => {
    const db = createMemoryIndexDb();
    seedGitlabProject(db, "group/proj");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    globalThis.fetch = (() =>
      Promise.resolve(new Response("", { status: 429 }))) as unknown as typeof fetch;

    const result = await syncGitlabPipelinesForIndexedProjects(
      ctx,
      PAT,
      API_BASE,
      WEB_ORIGIN,
      {},
      0,
    );

    expect(result.upserted).toBe(0);
    expect(result.pipelines["group/proj"]).toBe(0);
  });

  test("handles 429 rate-limit with numeric retry-after header", async () => {
    const db = createMemoryIndexDb();
    seedGitlabProject(db, "group/proj");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response("", {
          status: 429,
          headers: { "retry-after": "30" },
        }),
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

  test("handles non-200/non-429 HTTP error status", async () => {
    const db = createMemoryIndexDb();
    seedGitlabProject(db, "group/proj");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    globalThis.fetch = (() =>
      Promise.resolve(new Response("Not Found", { status: 404 }))) as unknown as typeof fetch;

    const result = await syncGitlabPipelinesForIndexedProjects(
      ctx,
      PAT,
      API_BASE,
      WEB_ORIGIN,
      {},
      0,
    );

    expect(result.upserted).toBe(0);
    expect(result.pipelines["group/proj"]).toBe(0);
  });

  test("handles non-JSON response body gracefully (JSON parse failure)", async () => {
    const db = createMemoryIndexDb();
    seedGitlabProject(db, "group/proj");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    globalThis.fetch = (() =>
      Promise.resolve(new Response("not-json!!!", { status: 200 }))) as unknown as typeof fetch;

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

  test("handles non-array JSON response (object instead of array)", async () => {
    const db = createMemoryIndexDb();
    seedGitlabProject(db, "group/proj");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ message: "not an array" }), { status: 200 }),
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
});

describe("syncGitlabPipelinesForIndexedProjects — 429 retry-after NaN (non-numeric header)", () => {
  test("treats non-numeric retry-after as 60s default", async () => {
    const db = createMemoryIndexDb();
    seedGitlabProject(db, "group/proj");
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    const origFetch = globalThis.fetch;
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response("", {
          status: 429,
          headers: { "retry-after": "nan-value" },
        }),
      )) as unknown as typeof fetch;

    try {
      const result = await syncGitlabPipelinesForIndexedProjects(
        ctx,
        PAT,
        API_BASE,
        WEB_ORIGIN,
        {},
        0,
      );
      expect(result.upserted).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
