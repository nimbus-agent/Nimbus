import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  createMemoryIndexDb,
  createStubVault,
  expectServiceItemCount,
  expectSyncNoopResult,
  syncTestContext,
  testConnectorSyncNoop,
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

  // ─── no-op when results_dir key is missing ───────────────────────────────
  testConnectorSyncNoop(
    "no-op when results_dir vault key is null",
    makeSyncable,
    createStubVault({ "great_expectations.results_dir": null }),
  );

  test("no-op when results_dir vault key is empty string", async () => {
    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": "" }),
        "great_expectations",
      ),
      null,
    );
    expectSyncNoopResult(r);
  });

  test("no-op when results_dir vault key is whitespace only", async () => {
    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": "   " }),
        "great_expectations",
      ),
      null,
    );
    expectSyncNoopResult(r);
  });

  // ─── happy path: valid artefact → items indexed ──────────────────────────
  test("indexes a valid GX artefact and returns itemsUpserted=1", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(dir, "result.json", makeArtefact());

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
    expect(r.cursor).toContain("nimbus-gx1:");
    expectServiceItemCount(db, "great_expectations", 1);
  });

  // ─── cursor always advances even with zero items ─────────────────────────
  test("cursor advances to nimbus-gx1 even when directory is empty", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);

    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": dir }),
        "great_expectations",
      ),
      null,
    );
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-gx1:");
    expectServiceItemCount(db, "great_expectations", 0);
  });

  // ─── unreadable directory is silently skipped ────────────────────────────
  test("handles non-existent results_dir without throwing (returns cursor)", async () => {
    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": "/nonexistent/gx-test-path-xyz" }),
        "great_expectations",
      ),
      null,
    );
    // collectJsonFiles swallows the readdir error → no files → 0 upserted
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-gx1:");
  });

  // ─── file too large → skipped ────────────────────────────────────────────
  test("skips a file whose byte length exceeds MAX_FILE_BYTES (4 MB)", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);

    // Write a file just over 4 MB
    const oversize = Buffer.alloc(4 * 1024 * 1024 + 1, 0x41); // 4MB+1 'A' chars
    const filePath = join(dir, "big.json");
    await writeFile(filePath, oversize);

    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": dir }),
        "great_expectations",
      ),
      null,
    );
    expect(r.itemsUpserted).toBe(0);
    expectServiceItemCount(db, "great_expectations", 0);
  });

  // ─── invalid JSON → skipped ──────────────────────────────────────────────
  test("skips a file with invalid JSON content", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeFile(join(dir, "bad.json"), "this is not json!!!");

    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": dir }),
        "great_expectations",
      ),
      null,
    );
    expect(r.itemsUpserted).toBe(0);
  });

  // ─── JSON that is not an object (array at top level) → skipped ──────────
  test("skips a file whose top-level JSON is an array (not a record)", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(dir, "array.json", [1, 2, 3]);

    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": dir }),
        "great_expectations",
      ),
      null,
    );
    expect(r.itemsUpserted).toBe(0);
  });

  // ─── JSON null at top level → skipped ────────────────────────────────────
  test("skips a file whose top-level JSON is null", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(dir, "null.json", null);

    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": dir }),
        "great_expectations",
      ),
      null,
    );
    expect(r.itemsUpserted).toBe(0);
  });

  // ─── artefact with no "results" key (or non-array) → 0 upserted ─────────
  test("skips artefact when results field is absent", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(dir, "no-results.json", { meta: {}, statistics: {} });

    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": dir }),
        "great_expectations",
      ),
      null,
    );
    expect(r.itemsUpserted).toBe(0);
  });

  test("skips artefact when results field is not an array", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(dir, "results-string.json", { meta: {}, results: "not-an-array" });

    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": dir }),
        "great_expectations",
      ),
      null,
    );
    expect(r.itemsUpserted).toBe(0);
  });

  // ─── results entry missing expectation_type → skipped ───────────────────
  test("skips a result entry that has no expectation_type", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    const data = makeArtefact({
      results: [
        {
          expectation_config: { kwargs: { column: "id" } }, // no expectation_type
          success: true,
          result: {},
        },
      ],
    });
    await writeJson(dir, "no-type.json", data);

    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": dir }),
        "great_expectations",
      ),
      null,
    );
    expect(r.itemsUpserted).toBe(0);
  });

  test("skips a result entry that has empty-string expectation_type", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    const data = makeArtefact({
      results: [
        {
          expectation_config: { expectation_type: "", kwargs: {} },
          success: true,
          result: {},
        },
      ],
    });
    await writeJson(dir, "empty-type.json", data);

    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": dir }),
        "great_expectations",
      ),
      null,
    );
    expect(r.itemsUpserted).toBe(0);
  });

  // ─── result entry that is not a record (primitive) → skipped ─────────────
  test("skips non-object entries in results array", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    const data = makeArtefact({
      results: [
        "not-an-object", // primitive — asRecord returns undefined
        {
          expectation_config: {
            expectation_type: "expect_column_to_exist",
            kwargs: { column: "id" },
          },
          success: true,
          result: {},
        },
      ],
    });
    await writeJson(dir, "mixed-results.json", data);

    const db = createMemoryIndexDb();
    const r = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": dir }),
        "great_expectations",
      ),
      null,
    );
    // Only the valid entry is indexed
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── multiple files → all indexed ────────────────────────────────────────
  test("indexes multiple valid artefact files", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);

    await writeJson(
      dir,
      "r1.json",
      makeArtefact({ meta: { expectation_suite_name: "suite_a", batch_id: "b1", run_id: "r1" } }),
    );
    await writeJson(
      dir,
      "r2.json",
      makeArtefact({ meta: { expectation_suite_name: "suite_b", batch_id: "b2", run_id: "r2" } }),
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
    expect(r.itemsUpserted).toBe(2);
    expectServiceItemCount(db, "great_expectations", 2);
  });

  // ─── non-JSON files are ignored ──────────────────────────────────────────
  test("ignores non-.json files in the results directory", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeFile(join(dir, "readme.txt"), "not json");
    await writeFile(join(dir, "data.csv"), "a,b,c");
    await writeJson(dir, "valid.json", makeArtefact());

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

  // ─── subdirectory walk ────────────────────────────────────────────────────
  test("recursively walks subdirectories", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    const sub = join(dir, "subdir");
    await mkdir(sub);
    await writeJson(
      sub,
      "result.json",
      makeArtefact({ meta: { expectation_suite_name: "nested", batch_id: "bx", run_id: "rx" } }),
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
    expectServiceItemCount(db, "great_expectations", 1);
  });

  // ─── serviceId and defaults ───────────────────────────────────────────────
  test("serviceId is great_expectations", () => {
    const sync = makeSyncable();
    expect(sync.serviceId).toBe("great_expectations");
  });

  test("defaultIntervalMs is 10 minutes", () => {
    const sync = makeSyncable();
    expect(sync.defaultIntervalMs).toBe(10 * 60 * 1000);
  });

  test("initialSyncDepthDays is 30", () => {
    const sync = makeSyncable();
    expect(sync.initialSyncDepthDays).toBe(30);
  });
});
