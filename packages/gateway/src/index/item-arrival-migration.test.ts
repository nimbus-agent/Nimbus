import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { evaluateWatchersStartupCatchUp } from "../automation/watcher-engine.ts";
import { runIndexedSchemaMigrations } from "./migrations/runner.ts";

let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 125);
});

function item(id: string, modifiedAt: number, service = "slack", type = "message"): void {
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, metadata)
     VALUES (?, ?, ?, ?, 't', ?, 1, '{"status":"triggered"}')`,
    [id, service, type, id, modifiedAt],
  );
}

const PASSES = ["decision_pass_state", "glossary_pass_state", "premortem_pass_state"] as const;

function place(table: string, ms: number, id: string): void {
  db.run(
    `INSERT INTO ${table} (id, watermark_ms, watermark_id, last_pass_at) VALUES (1, ?, ?, 1)
     ON CONFLICT (id) DO UPDATE SET watermark_ms = excluded.watermark_ms,
       watermark_id = excluded.watermark_id, last_pass_at = excluded.last_pass_at`,
    [ms, id],
  );
}

function seqOf(table: string): number | undefined {
  const row = db.query(`SELECT arrival_seq FROM ${table} LIMIT 1`).get() as {
    arrival_seq: number;
  } | null;
  return row?.arrival_seq;
}

function itemsAfter(seq: number | undefined): string[] {
  const rows = db
    .query("SELECT item_id FROM item_arrival WHERE seq > ? ORDER BY seq")
    .all(seq ?? 0) as { item_id: string }[];
  return rows.map((r) => r.item_id);
}

describe("V126: from an own-time cursor to an arrival number", () => {
  test.each(PASSES)("%s goes on at the item it would have read next, ties included", (table) => {
    item("c", 20);
    item("b", 10);
    item("a", 10);
    item("d", 10);
    place(table, 10, "b");
    runIndexedSchemaMigrations(db, 126);
    expect(itemsAfter(seqOf(table))).toEqual(["d", "c"]);
  });

  test("a place whose item is gone, or before the first item, keeps its meaning", () => {
    item("a", 10);
    item("b", 30);
    place("decision_pass_state", 20, "gone");
    place("glossary_pass_state", 5, "gone");
    runIndexedSchemaMigrations(db, 126);
    expect(itemsAfter(seqOf("decision_pass_state"))).toEqual(["b"]);
    expect(itemsAfter(seqOf("glossary_pass_state"))).toEqual(["a", "b"]);
  });

  test("a catch-up cursor moves the same way", () => {
    item("a", 10);
    item("b", 20);
    db.run(
      `INSERT INTO source_catchup_state (pass, service_type, watermark_ms, watermark_id, done)
       VALUES ('decisions', 'slack:message', 10, 'a', 0)`,
    );
    runIndexedSchemaMigrations(db, 126);
    expect(itemsAfter(seqOf("source_catchup_state"))).toEqual(["b"]);
  });

  test("a pass that never ran starts at the first item", () => {
    item("a", 10);
    runIndexedSchemaMigrations(db, 126);
    for (const table of PASSES) expect(seqOf(table) ?? 0).toBe(0);
  });

  test("an empty index moves with every place at 0", () => {
    place("decision_pass_state", 10, "gone");
    runIndexedSchemaMigrations(db, 126);
    expect(seqOf("decision_pass_state")).toBe(0);
    expect(itemsAfter(0)).toEqual([]);
  });

  test("a watcher announces nothing that was there before", () => {
    const now = 1_800_000_000_000;
    item("p", now - 1_000, "pagerduty", "incident");
    db.run(
      `INSERT INTO watcher (id, name, enabled, condition_type, condition_json, action_type, action_json, created_at)
       VALUES ('w', 'w', 1, 'incident_opened', '{"filter":{}}', 'notify', '{}', 1)`,
    );
    runIndexedSchemaMigrations(db, 126);
    const fired: string[] = [];
    evaluateWatchersStartupCatchUp(db, now, (_t, body) => void fired.push(body));
    expect(fired).toEqual([]);

    item("q", now - 2_000, "pagerduty", "incident");
    evaluateWatchersStartupCatchUp(db, now + 1, (_t, body) => void fired.push(body));
    expect(fired).toHaveLength(1);
  });
});
