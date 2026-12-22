import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { upsertIndexedItem } from "../index/item-store.ts";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import { buildFlagsReport, type FlagRow, selectFlagRows } from "./stale-flags.ts";

const NOW = 1_800_000_000_000;

function row(title: string, metadata: Record<string, unknown>, service = "unleash"): FlagRow {
  return { id: title, service, externalId: title, title, url: null, metadata };
}

let db: Database;
beforeEach(() => {
  db = openMigratedMemoryDb();
});
afterEach(() => db.close());

describe("buildFlagsReport", () => {
  test("orders stale flags by change time, undated last, ties by title", () => {
    const stale = (title: string, updatedAt?: number) =>
      row(title, {
        stale: true,
        ...(updatedAt === undefined ? {} : { updated_at: updatedAt }),
      });
    const report = buildFlagsReport(
      [stale("undated-b"), stale("new", 20), stale("undated-a"), stale("b", 10), stale("a", 10)],
      NOW,
      90,
    );
    expect(report.stale.map((f) => f.title)).toEqual(["a", "b", "new", "undated-a", "undated-b"]);
  });

  test("counts flags it cannot judge by service", () => {
    const report = buildFlagsReport(
      [row("x", {}, "other"), row("y", {}, "other"), row("z", { archived: true })],
      NOW,
      90,
    );
    expect(report).toMatchObject({ cannotJudge: { other: 2 }, archived: 1, stale: [] });
  });
});

describe("selectFlagRows", () => {
  test("reads unusable metadata as empty, and no bindings as no rows", () => {
    upsertIndexedItem(db, {
      service: "unleash",
      type: "feature_flag",
      externalId: "f",
      title: "f",
      modifiedAt: 1,
      syncedAt: 1,
    });
    for (const metadata of [null, "not json", "[1]", "null"]) {
      db.run("UPDATE item SET metadata = ?", [metadata]);
      expect(selectFlagRows(db, {})[0]?.metadata).toEqual({});
    }
    expect(selectFlagRows(db, { bindings: [] })).toEqual([]);
    expect(selectFlagRows(db, { environment: "prod" })).toEqual([]);
  });
});
