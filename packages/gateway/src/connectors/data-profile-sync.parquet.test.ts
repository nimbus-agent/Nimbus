import { afterEach, describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createMemoryIndexDb,
  createStubVault,
  expectServiceItemCount,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { createDataProfileSyncable, type ParquetMetadataReader } from "./data-profile-sync.ts";
import {
  makeOptions,
  makeTempDir,
  nullParquetReader,
} from "./testing/data-profile-sync.test-helpers.ts";

/** A parquet metadata reader that returns a valid minimal metadata object. */
function makeParquetReader(
  schema: Array<{ name?: unknown; type?: unknown }> = [],
  num_rows?: number | bigint,
): ParquetMetadataReader {
  return async () => ({ schema, ...(num_rows !== undefined ? { num_rows } : {}) });
}

// ─── happy path: Parquet file indexed ────────────────────────────────────────

describe("data-profile-sync — Parquet happy path", () => {
  let cleanup: (() => Promise<void>) | null = null;

  afterEach(async () => {
    if (cleanup !== null) {
      await cleanup();
      cleanup = null;
    }
  });

  test("indexes a .parquet file with schema and row count", async () => {
    const { dir, cleanup: c } = await makeTempDir();
    cleanup = c;
    // Write a placeholder file — parquet reader is injected
    await writeFile(join(dir, "table.parquet"), "parquet-content-placeholder");

    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(
      makeOptions({
        readParquetMetadata: makeParquetReader(
          [
            { name: "id", type: "INT64" },
            { name: "name", type: "BYTE_ARRAY" },
          ],
          100n,
        ),
      }),
    );
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": dir }), "dataprofile"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "dataprofile", 1);
  });

  test("skips a .parquet file when readParquetMetadata returns null (corrupt)", async () => {
    const { dir, cleanup: c } = await makeTempDir();
    cleanup = c;
    await writeFile(join(dir, "bad.parquet"), "not-parquet");

    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(makeOptions({ readParquetMetadata: nullParquetReader }));
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": dir }), "dataprofile"),
      null,
    );
    // profileParquet returns null → skipped
    expect(r.itemsUpserted).toBe(0);
    expectServiceItemCount(db, "dataprofile", 0);
  });

  test("parquet schema elements without 'type' are skipped (group elements)", async () => {
    const { dir, cleanup: c } = await makeTempDir();
    cleanup = c;
    await writeFile(join(dir, "grouped.parquet"), "placeholder");

    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(
      makeOptions({
        readParquetMetadata: makeParquetReader(
          [
            { name: "group_element" }, // no type — should be skipped
            { name: "leaf_col", type: "FLOAT" },
          ],
          50,
        ),
      }),
    );
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": dir }), "dataprofile"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'dataprofile' LIMIT 1")
      .get() as { metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["columnCount"]).toBe(1); // only leaf_col, not group_element
  });

  test("parquet with num_rows as number (not bigint)", async () => {
    const { dir, cleanup: c } = await makeTempDir();
    cleanup = c;
    await writeFile(join(dir, "num.parquet"), "placeholder");

    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(
      makeOptions({
        readParquetMetadata: makeParquetReader([{ name: "col", type: "INT32" }], 999),
      }),
    );
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": dir }), "dataprofile"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
  });

  test("parquet with num_rows undefined → rowCountEstimate null", async () => {
    const { dir, cleanup: c } = await makeTempDir();
    cleanup = c;
    await writeFile(join(dir, "norows.parquet"), "placeholder");

    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(
      makeOptions({
        readParquetMetadata: makeParquetReader([{ name: "col", type: "BOOLEAN" }], undefined),
      }),
    );
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": dir }), "dataprofile"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'dataprofile' LIMIT 1")
      .get() as { metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["rowCountEstimate"]).toBeNull();
  });

  test("parquet with no schema array → empty columns", async () => {
    const { dir, cleanup: c } = await makeTempDir();
    cleanup = c;
    await writeFile(join(dir, "noschema.parquet"), "placeholder");

    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(
      makeOptions({
        // schema is undefined
        readParquetMetadata: async () => ({ num_rows: 10 }),
      }),
    );
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": dir }), "dataprofile"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
  });
});

// ─── profileParquet: statViaHandle returns null (line 207) ───────────────────

describe("data-profile-sync — profileParquet statViaHandle null path", () => {
  let cleanup: (() => Promise<void>) | null = null;

  afterEach(async () => {
    if (cleanup !== null) {
      await cleanup();
      cleanup = null;
    }
  });

  test("parquet file deleted after metadata read but before stat → skipped", async () => {
    const { dir, cleanup: c } = await makeTempDir();
    cleanup = c;

    const parquetPath = join(dir, "race.parquet");
    await writeFile(parquetPath, "placeholder");

    // Reader succeeds (returns metadata) but then we delete the file so statViaHandle fails
    const racingReader: ParquetMetadataReader = async (path: string) => {
      // Return valid metadata, but delete the file after so statViaHandle cannot open it
      await rm(path, { force: true });
      return {
        schema: [{ name: "col", type: "INT64" }],
        num_rows: 50,
      };
    };

    const db = createMemoryIndexDb();
    const sync = createDataProfileSyncable(makeOptions({ readParquetMetadata: racingReader }));
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": dir }), "dataprofile"),
      null,
    );
    // statViaHandle returns null (file gone) → profileParquet returns null → skipped
    expect(r.itemsUpserted).toBe(0);
  });
});

// ─── defaultReadParquetMetadata: no readParquetMetadata option ───────────────

describe("data-profile-sync — default parquet reader path", () => {
  let cleanup: (() => Promise<void>) | null = null;

  afterEach(async () => {
    if (cleanup !== null) {
      await cleanup();
      cleanup = null;
    }
  });

  test("when readParquetMetadata not provided, falls back to default (hyparquet on invalid file → null → skip)", async () => {
    const { dir, cleanup: c } = await makeTempDir();
    cleanup = c;
    // Write a non-parquet file as .parquet — hyparquet will fail → returns null → skip
    await writeFile(join(dir, "fake.parquet"), "this is not parquet data");

    const db = createMemoryIndexDb();
    // Omit readParquetMetadata to exercise the defaultReadParquetMetadata path (lines 52-58)
    const sync = createDataProfileSyncable({
      ensureDataprofileMcpRunning: async () => {},
      // readParquetMetadata intentionally omitted → defaultReadParquetMetadata used
    });
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "dataprofile.dir": dir }), "dataprofile"),
      null,
    );
    // hyparquet fails on invalid data → defaultReadParquetMetadata returns null → skipped
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-dataprofile1:");
  });
});

describe("data-profile-sync — a file that vanishes mid-read", () => {
  test("is left out, and the other files are still indexed", async () => {
    const { dir, cleanup } = await makeTempDir();
    try {
      await writeFile(join(dir, "gone.parquet"), "placeholder");
      await writeFile(join(dir, "kept.csv"), "id,name\n1,a\n");
      const db = createMemoryIndexDb();
      const sync = createDataProfileSyncable(
        makeOptions({
          readParquetMetadata: async (path) => {
            await rm(path);
            return { schema: [{ name: "id", type: "INT64" }], num_rows: 1 };
          },
        }),
      );
      const r = await sync.sync(
        syncTestContext(db, createStubVault({ "dataprofile.dir": dir }), "dataprofile"),
        null,
      );
      expect(r.itemsUpserted).toBe(1);
      expect(db.query("SELECT title FROM item").all()).toEqual([
        { title: expect.stringContaining("kept.csv") },
      ]);
    } finally {
      await cleanup();
    }
  });
});
