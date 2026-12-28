import { describe, expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import {
  makeArtefact,
  makeSyncable,
  makeTmpDir,
  setupGreatExpectationsSync,
  writeJson,
} from "./testing/great-expectations-sync.test-helpers.ts";

describe("great-expectations-sync", () => {
  const { tmpDirs } = setupGreatExpectationsSync();

  // ─── deriveBatchId: direct batch_id ──────────────────────────────────────
  test("uses direct batch_id from meta", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        meta: { expectation_suite_name: "s", batch_id: "direct-batch", run_id: "r" },
      }),
    );

    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": dir }),
        "great_expectations",
      ),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'great_expectations' LIMIT 1")
      .get() as { metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["batchId"]).toBe("direct-batch");
  });

  // ─── deriveBatchId: active_batch_definition_id fallback ──────────────────
  test("falls back to active_batch_definition_id when batch_id is absent", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        meta: {
          expectation_suite_name: "s",
          run_id: "r",
          active_batch_definition_id: "abd-id-fallback",
        },
      }),
    );

    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": dir }),
        "great_expectations",
      ),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'great_expectations' LIMIT 1")
      .get() as { metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["batchId"]).toBe("abd-id-fallback");
  });

  // ─── deriveBatchId: active_batch_definition object → batch_identifiers ───
  test("extracts batch_identifiers from active_batch_definition object", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        meta: {
          expectation_suite_name: "s",
          run_id: "r",
          active_batch_definition: { batch_identifiers: "batch-ident-value" },
        },
      }),
    );

    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": dir }),
        "great_expectations",
      ),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'great_expectations' LIMIT 1")
      .get() as { metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["batchId"]).toBe("batch-ident-value");
  });

  // ─── deriveBatchId: active_batch_definition → data_asset_name fallback ───
  test("extracts data_asset_name from active_batch_definition object when batch_identifiers absent", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        meta: {
          expectation_suite_name: "s",
          run_id: "r",
          active_batch_definition: { data_asset_name: "my-asset" },
        },
      }),
    );

    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": dir }),
        "great_expectations",
      ),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'great_expectations' LIMIT 1")
      .get() as { metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["batchId"]).toBe("my-asset");
  });

  // ─── deriveBatchId: active_batch_definition → datasource_name fallback ───
  test("extracts datasource_name from active_batch_definition when others absent", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        meta: {
          expectation_suite_name: "s",
          run_id: "r",
          active_batch_definition: { datasource_name: "my-datasource" },
        },
      }),
    );

    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": dir }),
        "great_expectations",
      ),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'great_expectations' LIMIT 1")
      .get() as { metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["batchId"]).toBe("my-datasource");
  });

  // ─── deriveBatchId: batch_spec → path ────────────────────────────────────
  test("extracts path from batch_spec when active_batch_definition is absent", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        meta: {
          expectation_suite_name: "s",
          run_id: "r",
          batch_spec: { path: "/data/file.parquet" },
        },
      }),
    );

    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": dir }),
        "great_expectations",
      ),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'great_expectations' LIMIT 1")
      .get() as { metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["batchId"]).toBe("/data/file.parquet");
  });

  // ─── deriveBatchId: batch_spec → table_name fallback ─────────────────────
  test("extracts table_name from batch_spec when path is absent", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        meta: {
          expectation_suite_name: "s",
          run_id: "r",
          batch_spec: { table_name: "orders_table" },
        },
      }),
    );

    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": dir }),
        "great_expectations",
      ),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'great_expectations' LIMIT 1")
      .get() as { metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["batchId"]).toBe("orders_table");
  });

  // ─── deriveBatchId: falls back to "_" when nothing present ───────────────
  test("batchId falls back to underscore when no batch fields are present", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        meta: { expectation_suite_name: "s", run_id: "r" },
      }),
    );

    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": dir }),
        "great_expectations",
      ),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'great_expectations' LIMIT 1")
      .get() as { metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["batchId"]).toBe("_");
  });

  // ─── deriveBatchId: empty-string batch_id falls through ──────────────────
  test("empty-string batch_id falls through to next source", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        meta: {
          expectation_suite_name: "s",
          run_id: "r",
          batch_id: "", // empty → falls through
          batch_spec: { path: "/data/fallback.parquet" },
        },
      }),
    );

    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": dir }),
        "great_expectations",
      ),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'great_expectations' LIMIT 1")
      .get() as { metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["batchId"]).toBe("/data/fallback.parquet");
  });
});
