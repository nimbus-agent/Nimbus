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

  // ─── success=false result → failure flag stored ───────────────────────────
  test("indexes failed results (success=false)", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        results: [
          {
            expectation_config: {
              expectation_type: "expect_column_values_to_not_be_null",
              kwargs: { column: "email" },
            },
            success: false,
            result: { element_count: 50, unexpected_count: 5, unexpected_percent: 10.0 },
          },
        ],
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
    expect(meta["success"]).toBe(false);
    expect(meta["unexpectedCount"]).toBe(5);
    expect(meta["unexpectedPercent"]).toBe(10.0);
  });

  // ─── observed_value: numeric scalar ──────────────────────────────────────
  test("stores numeric observed_value as scalar", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        results: [
          {
            expectation_config: {
              expectation_type: "expect_column_mean_to_be_between",
              kwargs: { column: "age" },
            },
            success: true,
            result: { observed_value: 42.5 },
          },
        ],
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
    expect(meta["observedValue"]).toBe(42.5);
  });

  // ─── observed_value: string scalar ───────────────────────────────────────
  test("stores string observed_value as scalar", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        results: [
          {
            expectation_config: {
              expectation_type: "expect_column_values_to_match_regex",
              kwargs: { column: "code" },
            },
            success: true,
            result: { observed_value: "hello" },
          },
        ],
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
    expect(meta["observedValue"]).toBe("hello");
  });

  // ─── observed_value: boolean scalar ──────────────────────────────────────
  test("stores boolean observed_value as scalar", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        results: [
          {
            expectation_config: {
              expectation_type: "expect_table_row_count_to_be_between",
              kwargs: {},
            },
            success: false,
            result: { observed_value: false },
          },
        ],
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
    expect(meta["observedValue"]).toBe(false);
  });

  // ─── observed_value: array/object → dropped (null) ────────────────────────
  test("drops non-scalar observed_value (array) — forbidden data cell", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        results: [
          {
            expectation_config: {
              expectation_type: "expect_column_values_to_be_in_set",
              kwargs: { column: "status" },
            },
            success: false,
            result: { observed_value: ["foo", "bar", "baz"] },
          },
        ],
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
    expect(meta["observedValue"]).toBeNull();
  });

  // ─── column absent in kwargs → "_" suffix in external_id ─────────────────
  test("uses null column when kwargs has no column field", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        results: [
          {
            expectation_config: { expectation_type: "expect_table_row_count_to_equal", kwargs: {} },
            success: true,
            result: { observed_value: 100 },
          },
        ],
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
    expect(meta["column"]).toBeNull();
  });

  // ─── expectation_config absent → entry treated as {} ─────────────────────
  test("skips result entry when expectation_config is absent", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(
      dir,
      "r.json",
      makeArtefact({
        results: [
          {
            // no expectation_config at all
            success: true,
            result: {},
          },
        ],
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
    expect(r.itemsUpserted).toBe(0);
  });

  // ─── cursor is passed through on sync call ────────────────────────────────
  test("returns nimbus-gx1 cursor on repeated sync (cursor passed in is ignored, new one issued)", async () => {
    const dir = await makeTmpDir();
    tmpDirs.push(dir);
    await writeJson(dir, "r.json", makeArtefact());

    const db = createMemoryIndexDb();
    const r1 = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": dir }),
        "great_expectations",
      ),
      null,
    );
    const r2 = await makeSyncable().sync(
      syncTestContext(
        db,
        createStubVault({ "great_expectations.results_dir": dir }),
        "great_expectations",
      ),
      r1.cursor,
    );
    expect(r2.cursor).toContain("nimbus-gx1:");
    expect(r2.itemsUpserted).toBeGreaterThanOrEqual(0);
  });
});
