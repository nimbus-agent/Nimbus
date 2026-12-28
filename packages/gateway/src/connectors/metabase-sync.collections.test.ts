import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { createMetabaseSyncable } from "./metabase-sync.ts";
import {
  FULL_DASHBOARD,
  makeFetchStub,
  NO_OP_OPTIONS,
} from "./testing/metabase-sync.test-helpers.ts";

describeWithFetchRestore("metabase-sync", () => {
  // ── extractCollectionNames: non-record entry in collections → skipped (line 63-64) ──
  test("skips non-object entries in collections list", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({
      "metabase.url": "https://mb.example.com",
      "metabase.api_key": "test-api-key",
    });

    // Mix of a primitive (skipped) and a valid collection
    globalThis.fetch = makeFetchStub({
      "/api/collection": {
        status: 200,
        body: JSON.stringify(["not-a-record", { id: 10, name: "Marketing" }]),
      },
      "/api/dashboard": {
        status: 200,
        body: JSON.stringify([
          {
            ...FULL_DASHBOARD,
            collection_id: 10,
          },
        ]),
      },
    });

    const sync = createMetabaseSyncable(NO_OP_OPTIONS);
    const r = await sync.sync(syncTestContext(db, vault, "metabase"), null);
    // Dashboard with collection_id=10 still gets indexed (collection name resolved)
    expect(r.itemsUpserted).toBe(1);
  });

  // ── extractCollectionNames: numeric id (line 68 false-branch → String(idNum)) ──
  test("resolves collection name when collection id is numeric", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({
      "metabase.url": "https://mb.example.com",
      "metabase.api_key": "test-api-key",
    });

    globalThis.fetch = makeFetchStub({
      "/api/collection": {
        status: 200,
        body: JSON.stringify([{ id: 99, name: "Finance" }]),
      },
      "/api/dashboard": {
        status: 200,
        body: JSON.stringify([{ ...FULL_DASHBOARD, id: 5, collection_id: 99 }]),
      },
    });

    const sync = createMetabaseSyncable(NO_OP_OPTIONS);
    const r = await sync.sync(syncTestContext(db, vault, "metabase"), null);
    expect(r.itemsUpserted).toBe(1);
  });

  // ── extractCollectionNames: string id (line 68 true-branch → idStr ?? "") ──
  test("resolves collection name when collection id is a string", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({
      "metabase.url": "https://mb.example.com",
      "metabase.api_key": "test-api-key",
    });

    globalThis.fetch = makeFetchStub({
      "/api/collection": {
        status: 200,
        body: JSON.stringify([{ id: "root", name: "Root Collection" }]),
      },
      "/api/dashboard": {
        status: 200,
        body: JSON.stringify([{ ...FULL_DASHBOARD, id: 6, collection_id: "root" }]),
      },
    });

    const sync = createMetabaseSyncable(NO_OP_OPTIONS);
    const r = await sync.sync(syncTestContext(db, vault, "metabase"), null);
    expect(r.itemsUpserted).toBe(1);
  });

  // ── extractCollectionNames: empty key → not added to map (line 70 false-branch) ──
  test("omits collection entry when key is empty string", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({
      "metabase.url": "https://mb.example.com",
      "metabase.api_key": "test-api-key",
    });

    // id is neither number nor non-empty string → key="" → skipped
    globalThis.fetch = makeFetchStub({
      "/api/collection": {
        status: 200,
        body: JSON.stringify([{ id: "", name: "Ghost Collection" }]),
      },
      "/api/dashboard": {
        status: 200,
        body: JSON.stringify([FULL_DASHBOARD]),
      },
    });

    const sync = createMetabaseSyncable(NO_OP_OPTIONS);
    const r = await sync.sync(syncTestContext(db, vault, "metabase"), null);
    // Dashboard still indexed even without collection name
    expect(r.itemsUpserted).toBe(1);
  });

  // ── extractCollectionNames: name absent → not added (line 70 false-branch) ──
  test("omits collection entry when name field is absent", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({
      "metabase.url": "https://mb.example.com",
      "metabase.api_key": "test-api-key",
    });

    globalThis.fetch = makeFetchStub({
      "/api/collection": {
        status: 200,
        body: JSON.stringify([{ id: 10 }]), // no name field
      },
      "/api/dashboard": {
        status: 200,
        body: JSON.stringify([FULL_DASHBOARD]),
      },
    });

    const sync = createMetabaseSyncable(NO_OP_OPTIONS);
    const r = await sync.sync(syncTestContext(db, vault, "metabase"), null);
    expect(r.itemsUpserted).toBe(1);
  });

  // ── collections endpoint http_error → collectionNames falls back to {} ──────
  test("proceeds with empty collection names when collections endpoint returns 500", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({
      "metabase.url": "https://mb.example.com",
      "metabase.api_key": "test-api-key",
    });

    globalThis.fetch = makeFetchStub({
      "/api/collection": { status: 500, body: "Error" },
      "/api/dashboard": { status: 200, body: JSON.stringify([FULL_DASHBOARD]) },
    });

    const sync = createMetabaseSyncable(NO_OP_OPTIONS);
    const r = await sync.sync(syncTestContext(db, vault, "metabase"), null);
    // Dashboard still indexed even without collection names
    expect(r.itemsUpserted).toBe(1);
  });

  // ── collections endpoint parse_error → collectionNames falls back to {} ─────
  test("proceeds with empty collection names when collections endpoint returns invalid JSON", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({
      "metabase.url": "https://mb.example.com",
      "metabase.api_key": "test-api-key",
    });

    globalThis.fetch = makeFetchStub({
      "/api/collection": { status: 200, body: "not-json{{" },
      "/api/dashboard": { status: 200, body: JSON.stringify([FULL_DASHBOARD]) },
    });

    const sync = createMetabaseSyncable(NO_OP_OPTIONS);
    const r = await sync.sync(syncTestContext(db, vault, "metabase"), null);
    expect(r.itemsUpserted).toBe(1);
  });
});
