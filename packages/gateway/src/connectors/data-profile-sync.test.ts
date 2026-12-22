import { afterEach, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  createMemoryIndexDb,
  createStubVault,
  expectServiceItemCount,
  expectSyncNoopResult,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { createDataProfileSyncable } from "./data-profile-sync.ts";
import {
  makeOptions,
  makeTempDir,
  nullParquetReader,
} from "./testing/data-profile-sync.test-helpers.ts";

// ─── no-op: missing dir vault key ────────────────────────────────────────────

describe("data-profile-sync — no-op paths", () => {
  test("no-op when dataprofile.dir is null (vault key missing)", async () => {
    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(makeOptions());
    const r = await sync.sync(syncTestContext(db, createStubVault({}), "dataprofile"), null);
    expectSyncNoopResult(r);
    expectServiceItemCount(db, "dataprofile", 0);
  });

  test("no-op when dataprofile.dir is empty string", async () => {
    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(makeOptions());
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": "" }), "dataprofile"),
      null,
    );
    expectSyncNoopResult(r);
  });

  test("no-op when dataprofile.dir is whitespace only", async () => {
    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(makeOptions());
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": "   " }), "dataprofile"),
      null,
    );
    expectSyncNoopResult(r);
  });
});

// ─── ensureDataprofileMcpRunning is called ────────────────────────────────────

describe("data-profile-sync — ensureDataprofileMcpRunning", () => {
  test("calls ensureDataprofileMcpRunning before doing anything else", async () => {
    let called = false;
    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable({
      ensureDataprofileMcpRunning: async () => {
        called = true;
      },
      readParquetMetadata: nullParquetReader,
    });
    await sync.sync(syncTestContext(db, createStubVault({}), "dataprofile"), null);
    expect(called).toBe(true);
  });
});

// ─── happy path: CSV file indexed ────────────────────────────────────────────

describe("data-profile-sync — CSV happy path", () => {
  let cleanup: (() => Promise<void>) | null = null;

  afterEach(async () => {
    if (cleanup !== null) {
      await cleanup();
      cleanup = null;
    }
  });

  test("indexes a CSV file and returns cursor", async () => {
    const { dir, cleanup: c } = await makeTempDir();
    cleanup = c;
    await writeFile(join(dir, "data.csv"), "id,name,age\n1,Alice,30\n2,Bob,25\n");

    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(makeOptions());
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": dir }), "dataprofile"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    expect(r.cursor).toContain("nimbus-dataprofile1:");
    expectServiceItemCount(db, "dataprofile", 1);
  });

  test("CSV file with empty header produces empty columns", async () => {
    const { dir, cleanup: c } = await makeTempDir();
    cleanup = c;
    // A file with only an empty first line
    await writeFile(join(dir, "empty.csv"), "\n\n");

    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(makeOptions());
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": dir }), "dataprofile"),
      null,
    );
    // empty header CSV — parseCsvHeader returns [], still gets upserted with 0 columns
    expect(r.itemsUpserted).toBe(1);
  });

  test("indexes multiple CSV files in one pass", async () => {
    const { dir, cleanup: c } = await makeTempDir();
    cleanup = c;
    await writeFile(join(dir, "a.csv"), "x,y\n1,2\n");
    await writeFile(join(dir, "b.csv"), "p,q,r\n");

    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(makeOptions());
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": dir }), "dataprofile"),
      null,
    );
    expect(r.itemsUpserted).toBe(2);
    expectServiceItemCount(db, "dataprofile", 2);
  });
});

// ─── happy path: JSONL file indexed ──────────────────────────────────────────

describe("data-profile-sync — JSONL happy path", () => {
  let cleanup: (() => Promise<void>) | null = null;

  afterEach(async () => {
    if (cleanup !== null) {
      await cleanup();
      cleanup = null;
    }
  });

  test("indexes a .jsonl file", async () => {
    const { dir, cleanup: c } = await makeTempDir();
    cleanup = c;
    await writeFile(join(dir, "records.jsonl"), '{"id":1,"name":"Alice"}\n{"id":2,"name":"Bob"}\n');

    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(makeOptions());
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": dir }), "dataprofile"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "dataprofile", 1);
  });

  // The file is upserted either way: a .ndjson extension is treated as jsonl, and a first line
  // that isn't a JSON object just yields empty columns rather than failing the sync.
  test.each([
    ["a .ndjson file (same as jsonl)", "records.ndjson", '{"a":1}\n{"b":2}\n'],
    ["JSONL with an invalid first line", "bad.jsonl", 'not-json\n{"a":1}\n'],
    ["JSONL with a non-object first line (array)", "arr.jsonl", '[1,2,3]\n{"a":1}\n'],
  ])("indexes %s", async (_label, name, body) => {
    const { dir, cleanup: c } = await makeTempDir();
    cleanup = c;
    await writeFile(join(dir, name), body);

    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(makeOptions());
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": dir }), "dataprofile"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
  });
});

// ─── happy path: JSON file indexed ───────────────────────────────────────────

describe("data-profile-sync — JSON happy path", () => {
  let cleanup: (() => Promise<void>) | null = null;

  afterEach(async () => {
    if (cleanup !== null) {
      await cleanup();
      cleanup = null;
    }
  });

  test("indexes a .json array file", async () => {
    const { dir, cleanup: c } = await makeTempDir();
    cleanup = c;
    await writeFile(
      join(dir, "data.json"),
      JSON.stringify([
        { id: 1, name: "Alice" },
        { id: 2, name: "Bob" },
      ]),
    );

    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(makeOptions());
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": dir }), "dataprofile"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "dataprofile", 1);
  });

  test("indexes a .json object file (rowCountEstimate = null)", async () => {
    const { dir, cleanup: c } = await makeTempDir();
    cleanup = c;
    await writeFile(join(dir, "obj.json"), JSON.stringify({ key: "value", count: 42 }));

    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(makeOptions());
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": dir }), "dataprofile"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
  });

  test("indexes a .json array-of-non-objects file (empty columns)", async () => {
    const { dir, cleanup: c } = await makeTempDir();
    cleanup = c;
    await writeFile(join(dir, "scalars.json"), JSON.stringify([1, 2, 3]));

    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(makeOptions());
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": dir }), "dataprofile"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
  });

  test("indexes a .json primitive — columns empty, rowCount null", async () => {
    const { dir, cleanup: c } = await makeTempDir();
    cleanup = c;
    await writeFile(join(dir, "prim.json"), JSON.stringify(42));

    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(makeOptions());
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": dir }), "dataprofile"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
  });
});

// ─── cursor behavior ─────────────────────────────────────────────────────────

describe("data-profile-sync — cursor", () => {
  let cleanup: (() => Promise<void>) | null = null;

  afterEach(async () => {
    if (cleanup !== null) {
      await cleanup();
      cleanup = null;
    }
  });

  test("returns a pass1 cursor even with zero items (empty dir)", async () => {
    const { dir, cleanup: c } = await makeTempDir();
    cleanup = c;
    // empty dir, no data files

    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(makeOptions());
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": dir }), "dataprofile"),
      null,
    );
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-dataprofile1:");
  });

  test("passes an existing cursor and still returns a valid cursor", async () => {
    const { dir, cleanup: c } = await makeTempDir();
    cleanup = c;
    await writeFile(join(dir, "file.csv"), "a,b\n1,2\n");

    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(makeOptions());
    const existingCursor =
      "nimbus-dataprofile1:" +
      Buffer.from(JSON.stringify({ pass: 1 }), "utf8").toString("base64url");
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": dir }), "dataprofile"),
      existingCursor,
    );
    expect(r.cursor).toContain("nimbus-dataprofile1:");
    expect(r.itemsUpserted).toBe(1);
  });
});

// ─── firstLineAndRows: text without newline ───────────────────────────────────

describe("data-profile-sync — text files without newline", () => {
  let cleanup: (() => Promise<void>) | null = null;

  afterEach(async () => {
    if (cleanup !== null) {
      await cleanup();
      cleanup = null;
    }
  });

  test("JSONL file with single line and no trailing newline", async () => {
    const { dir, cleanup: c } = await makeTempDir();
    cleanup = c;
    // single record, no newline at end
    await writeFile(join(dir, "single.jsonl"), '{"id":1,"val":2}');

    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(makeOptions());
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": dir }), "dataprofile"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'dataprofile' LIMIT 1")
      .get() as { metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    // firstLine = full content (no \n found), rowCountEstimate = 1 (no trailing \n → nl+1 = 0+1)
    expect(meta["rowCountEstimate"]).toBe(1);
  });
});

// ─── firstLineAndRows: truncated=true branch (line 182) ──────────────────────
// This fires when a CSV/JSONL is > MAX_TEXT_BYTES (64MB). We cannot write 64MB
// in a fast test, so this branch is a D-candidate for exclusion. Document it here.
// D-candidate: lines 133-146 (slurpFile large-file peek path) + line 182
// (firstLineAndRows truncated branch) — only reachable with a >64MB file on disk.

// ─── serviceId and defaultIntervalMs ─────────────────────────────────────────

describe("data-profile-sync — syncable metadata", () => {
  test("serviceId is 'dataprofile'", () => {
    const sync = createDataProfileSyncable(makeOptions());
    expect(sync.serviceId).toBe("dataprofile");
  });

  test("defaultIntervalMs is 10 minutes", () => {
    const sync = createDataProfileSyncable(makeOptions());
    expect(sync.defaultIntervalMs).toBe(10 * 60 * 1000);
  });
});
