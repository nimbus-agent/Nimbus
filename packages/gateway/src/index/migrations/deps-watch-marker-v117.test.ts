import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { memVault, newIndex } from "../../../test/fixtures/data-test-helpers.ts";
import { upsertDepsWatchMarker } from "../../agents/_lib/deps-watch-store.ts";
import { runDataDelete } from "../../commands/data-delete.ts";
import {
  deleteAllItemsForService,
  deleteItemByPrimaryKey,
  itemPrimaryKey,
  upsertIndexedItem,
} from "../item-store.ts";
import { CURRENT_SCHEMA_VERSION } from "../local-index.ts";
import { maxRegisteredIndexedSchemaVersion, runIndexedSchemaMigrations } from "./runner.ts";
import { STEPS_V114_PLUS } from "./steps-v114-plus.ts";

const MARKER_COLUMNS = [
  "item_id",
  "to_key",
  "evaluated_at_ms",
  "score",
  "alerted",
  "first_run",
  "summary_json",
];

function columns(db: Database, table: string): string[] {
  return (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (c) => c.name,
  );
}

const markerCount = (db: Database): number =>
  (db.query("SELECT COUNT(*) AS n FROM deps_watch_marker").get() as { n: number }).n;

function seedPrWithMarker(db: Database, service: string, externalId: string): string {
  upsertIndexedItem(db, {
    service,
    type: "pr",
    externalId,
    title: "Bump x",
    modifiedAt: 1,
    syncedAt: 1,
    metadata: { state: "open" },
  });
  const id = itemPrimaryKey(service, externalId);
  upsertDepsWatchMarker(db, {
    itemId: id,
    toKey: "x\t2.0.0",
    evaluatedAtMs: 1,
    score: 0.7,
    alerted: true,
    firstRun: false,
    summary: { packages: ["x"], factors: [] },
  });
  return id;
}

describe("V117 deps_watch_marker (Phase 12 slice 8, W1)", () => {
  test("migrating a V116 database to V117 creates the table with W1's columns", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 116);
    expect(columns(db, "deps_watch_marker")).toEqual([]);
    runIndexedSchemaMigrations(db, 117);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 117 });
    expect(columns(db, "deps_watch_marker")).toEqual(MARKER_COLUMNS);
    // No foreign key (V116's precedent): the item-store deletes the marker with its item.
    expect(db.query("PRAGMA foreign_key_list(deps_watch_marker)").all()).toEqual([]);
    db.close();
  });

  test("the CHECK constraints refuse an alerted or first_run outside 0/1", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 117);
    const insert = (alerted: number, firstRun: number) =>
      db.run(
        "INSERT INTO deps_watch_marker (item_id, to_key, evaluated_at_ms, score, alerted, first_run) VALUES (?, 'k', 1, NULL, ?, ?)",
        [`i${String(alerted)}${String(firstRun)}`, alerted, firstRun],
      );
    expect(() => insert(1, 0)).not.toThrow();
    expect(() => insert(2, 0)).toThrow();
    expect(() => insert(0, 2)).toThrow();
    db.close();
  });

  test("CURRENT_SCHEMA_VERSION equals maxRegisteredIndexedSchemaVersion(), at least 117", () => {
    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(117);
    expect(maxRegisteredIndexedSchemaVersion()).toBe(CURRENT_SCHEMA_VERSION);
  });

  test("STEPS_V114_PLUS has no gap from 113 to the current version", () => {
    expect(STEPS_V114_PLUS).toHaveLength(CURRENT_SCHEMA_VERSION - 113);
    expect(STEPS_V114_PLUS[0]?.fromVersion).toBe(113);
    for (let i = 1; i < STEPS_V114_PLUS.length; i++) {
      expect(STEPS_V114_PLUS[i]?.fromVersion).toBe(STEPS_V114_PLUS[i - 1]?.toVersion);
    }
    expect(STEPS_V114_PLUS.at(-1)?.toVersion).toBe(CURRENT_SCHEMA_VERSION);
  });
});

describe("a marker is deleted with its item", () => {
  test("deleteItemByPrimaryKey deletes the item's marker and leaves the others", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    const gone = seedPrWithMarker(db, "github", "pr-1");
    const kept = seedPrWithMarker(db, "github", "pr-2");
    deleteItemByPrimaryKey(db, gone);
    const left = db.query("SELECT item_id FROM deps_watch_marker").all() as { item_id: string }[];
    expect(left.map((r) => r.item_id)).toEqual([kept]);
    db.close();
  });

  test("deleteAllItemsForService deletes the service's markers only", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    seedPrWithMarker(db, "github", "pr-1");
    seedPrWithMarker(db, "github", "pr-2");
    const other = seedPrWithMarker(db, "gitlab", "mr-1");
    deleteAllItemsForService(db, "github");
    const left = db.query("SELECT item_id FROM deps_watch_marker").all() as { item_id: string }[];
    expect(left.map((r) => r.item_id)).toEqual([other]);
    db.close();
  });

  test("nimbus data delete erases the service's markers", async () => {
    const idx = newIndex();
    seedPrWithMarker(idx.rawDb, "github", "pr-1");
    seedPrWithMarker(idx.rawDb, "gitlab", "mr-1");
    expect(markerCount(idx.rawDb)).toBe(2);
    await runDataDelete({ service: "github", dryRun: false, vault: memVault(), index: idx });
    expect(markerCount(idx.rawDb)).toBe(1);
  });
});
