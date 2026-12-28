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

  // ─── deriveRunId: string run_id ──────────────────────────────────────────
  test("uses string run_id directly from meta", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        meta: { expectation_suite_name: "s", batch_id: "b", run_id: "my-run-id" },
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
    expect(meta["runId"]).toBe("my-run-id");
  });

  // ─── deriveRunId: empty string run_id → falls through to object branch ───
  test("falls through to asRecord when run_id is empty string", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        meta: { expectation_suite_name: "s", batch_id: "b", run_id: "" },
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
  });

  // ─── deriveRunId: object run_id with run_name ─────────────────────────────
  test("extracts run_name from object run_id", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        meta: { expectation_suite_name: "s", batch_id: "b", run_id: { run_name: "obj-run-name" } },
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
    expect(meta["runId"]).toBe("obj-run-name");
  });

  // ─── deriveRunId: object run_id with run_time (no run_name) ──────────────
  test("falls back to run_time from object run_id when run_name is absent", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        meta: {
          expectation_suite_name: "s",
          batch_id: "b",
          run_id: { run_time: "2026-05-01T00:00:00Z" },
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
    expect(meta["runId"]).toBe("2026-05-01T00:00:00Z");
  });

  // ─── deriveRunId: object run_id with neither run_name nor run_time ────────
  test("runId is null when object run_id has neither run_name nor run_time", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        meta: { expectation_suite_name: "s", batch_id: "b", run_id: { other_field: "x" } },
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
    expect(meta["runId"]).toBeNull();
  });

  // ─── deriveRunTime: object run_id with run_time ───────────────────────────
  test("extracts runTime from object run_id.run_time when present", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        meta: {
          expectation_suite_name: "s",
          batch_id: "b",
          run_id: { run_time: "2026-05-01T10:00:00.000Z" },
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
    expect(meta["runTime"]).toBe("2026-05-01T10:00:00.000Z");
  });

  // ─── deriveRunTime: object run_id.run_time is empty string → fallback ────
  test("falls back to meta.run_time when object run_id.run_time is empty string", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        meta: {
          expectation_suite_name: "s",
          batch_id: "b",
          run_id: { run_time: "" },
          run_time: "2026-06-01T00:00:00.000Z",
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
    expect(meta["runTime"]).toBe("2026-06-01T00:00:00.000Z");
  });

  // ─── deriveRunTime: fallback to validation_time ───────────────────────────
  test("uses validation_time as runTime fallback when run_time is absent", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        meta: {
          expectation_suite_name: "s",
          batch_id: "b",
          run_id: null, // not an object → object branch skipped
          validation_time: "2026-04-15T08:00:00.000Z",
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
    expect(meta["runTime"]).toBe("2026-04-15T08:00:00.000Z");
  });

  // ─── successPercent from statistics ──────────────────────────────────────
  test("reads successPercent from statistics field", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        statistics: { success_percent: 75.5 },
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
    expect(meta["successPercent"]).toBe(75.5);
  });

  // ─── statistics absent → successPercent null ─────────────────────────────
  test("successPercent is null when statistics field is absent", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    const data = makeArtefact();
    delete (data as Record<string, unknown>)["statistics"];
    await writeJson(dir, "r.json", data);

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
    expect(meta["successPercent"]).toBeNull();
  });

  // ─── suiteName defaults to "_" when expectation_suite_name absent ────────
  test("suiteName defaults to underscore when not in meta", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        meta: { batch_id: "b", run_id: "r" }, // no expectation_suite_name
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
    expect(meta["suiteName"]).toBe("_");
  });

  // ─── meta field absent → empty defaults ──────────────────────────────────
  test("handles missing meta field in artefact gracefully", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    const data = makeArtefact();
    delete (data as Record<string, unknown>)["meta"];
    await writeJson(dir, "r.json", data);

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
    expect(meta["suiteName"]).toBe("_");
    expect(meta["batchId"]).toBe("_");
    expect(meta["runId"]).toBeNull();
  });
});
