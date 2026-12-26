import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  expectServiceItemCount,
  type SyncTestFetchParams,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { createLaunchdarklySyncable } from "./launchdarkly-sync.ts";
import {
  FULL_FLAG,
  makeFlagsResponse,
  makeProjectsResponse,
} from "./testing/launchdarkly-sync.test-helpers.ts";

describeWithFetchRestore("launchdarkly-sync", () => {
  // ─── Flag missing required "key" → skipped (mapped === null, lines 101-102) ─
  test("skips flags where mapLaunchDarklyFlagToItem returns null (missing key)", async () => {
    const db = createMemoryIndexDb();
    const flags = [
      { name: "No Key Flag" }, // missing "key" → mapLaunchDarklyFlagToItem returns null
      FULL_FLAG, // valid
    ];
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(makeFlagsResponse(flags), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createLaunchdarklySyncable({ ensureLaunchdarklyMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(
        db,
        createStubVault({
          "launchdarkly.token": "sdk-test",
          "launchdarkly.project_key": "proj",
        }),
        "launchdarkly",
      ),
      null,
    );
    // Only FULL_FLAG is indexed
    expect(r.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "launchdarkly", 1);
  });

  // ─── Non-record flag in items array → mapLaunchDarklyFlagToItem returns null ─
  test("skips non-object flag entries in items array (mapped === null)", async () => {
    const db = createMemoryIndexDb();
    const body = JSON.stringify({ items: ["not-an-object", null, 42, FULL_FLAG] });
    globalThis.fetch = (() =>
      Promise.resolve(new Response(body, { status: 200 }))) as unknown as typeof fetch;

    const sync = createLaunchdarklySyncable({ ensureLaunchdarklyMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(
        db,
        createStubVault({
          "launchdarkly.token": "sdk-test",
          "launchdarkly.project_key": "proj",
        }),
        "launchdarkly",
      ),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "launchdarkly", 1);
  });

  // ─── extractItems: parsed is not a record (line 58 ?? {} branch) ────────────
  test("fails the run when the parsed response is not an object", async () => {
    const db = createMemoryIndexDb();
    // Valid JSON but not an object — parsed = array → asRecord returns undefined → {}
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify([1, 2, 3]), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createLaunchdarklySyncable({ ensureLaunchdarklyMcpRunning: async () => {} });
    await expect(
      sync.sync(
        syncTestContext(
          db,
          createStubVault({ "launchdarkly.token": "sdk-test", "launchdarkly.project_key": "proj" }),
          "launchdarkly",
        ),
        null,
      ),
    ).rejects.toThrow("launchdarkly flags: the answer had an unexpected shape");
  });

  // ─── extractItems: root["items"] is not an array (line 60 false branch) ─────
  test("fails the run when the items field is not an array", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ items: "not-an-array" }), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createLaunchdarklySyncable({ ensureLaunchdarklyMcpRunning: async () => {} });
    await expect(
      sync.sync(
        syncTestContext(
          db,
          createStubVault({ "launchdarkly.token": "sdk-test", "launchdarkly.project_key": "proj" }),
          "launchdarkly",
        ),
        null,
      ),
    ).rejects.toThrow("launchdarkly flags: the answer had an unexpected shape");
  });

  // ─── extractProjectKeys: non-record project → skipped (lines 67-68) ─────────
  test("skips non-record project entries in project list", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/projects")) {
        // Mix: one non-record, one missing key, one valid
        return new Response(
          makeProjectsResponse(["not-a-record", { key: "" }, { key: "valid-proj" }]),
          { status: 200 },
        );
      }
      return new Response(makeFlagsResponse([FULL_FLAG]), { status: 200 });
    }) as typeof fetch;

    const sync = createLaunchdarklySyncable({ ensureLaunchdarklyMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(
        db,
        createStubVault({
          "launchdarkly.token": "sdk-test",
          "launchdarkly.project_key": null,
        }),
        "launchdarkly",
      ),
      null,
    );
    // Only "valid-proj" passes; the non-record and empty-key are skipped
    expect(r.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "launchdarkly", 1);
  });

  // ─── extractProjectKeys: key is empty string → skipped (line 71 false branch) ─
  test("skips projects with empty-string key in project list", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/projects")) {
        return new Response(makeProjectsResponse([{ key: "" }, { key: "real-proj" }]), {
          status: 200,
        });
      }
      return new Response(makeFlagsResponse([FULL_FLAG]), { status: 200 });
    }) as typeof fetch;

    const sync = createLaunchdarklySyncable({ ensureLaunchdarklyMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(
        db,
        createStubVault({
          "launchdarkly.token": "sdk-test",
          "launchdarkly.project_key": null,
        }),
        "launchdarkly",
      ),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "launchdarkly", 1);
  });

  // ─── cursor advances on zero flags (empty project list) ─────────────────────
  test("returns success cursor even when project list is empty", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/projects")) {
        return new Response(makeProjectsResponse([]), { status: 200 });
      }
      return new Response(makeFlagsResponse([]), { status: 200 });
    }) as typeof fetch;

    const sync = createLaunchdarklySyncable({ ensureLaunchdarklyMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(
        db,
        createStubVault({
          "launchdarkly.token": "sdk-test",
          "launchdarkly.project_key": null,
        }),
        "launchdarkly",
      ),
      null,
    );
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-launchdarkly1:");
  });
});
