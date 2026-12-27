import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { evaluateWatchersStartupCatchUp } from "../automation/watcher-engine.ts";
import { insertWatcher } from "../automation/watcher-store.ts";
import { discoverClosedEpics } from "../premortem/theme-discover.ts";
import { CATCHUP_SCAN_SQL, scanArrivals } from "../sources/source-catchup.ts";
import { highestArrival } from "./item-arrival.ts";
import { upsertIndexedItem } from "./item-store.ts";
import { LocalIndex } from "./local-index.ts";

let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
});

function put(externalId: string, over: { title?: string; at?: number; syncedAt?: number } = {}) {
  upsertIndexedItem(db, {
    service: "slack",
    type: "message",
    externalId,
    title: over.title ?? "t",
    bodyPreview: "body",
    modifiedAt: over.at ?? 1_000,
    syncedAt: over.syncedAt ?? 1_000,
    metadata: { a: 1 },
  });
}

function numbers(): Record<string, number> {
  const rows = db.query("SELECT item_id, seq FROM item_arrival ORDER BY seq").all() as {
    item_id: string;
    seq: number;
  }[];
  return Object.fromEntries(rows.map((r) => [r.item_id, r.seq]));
}

describe("the arrival number of an item", () => {
  test("grows with each new item, whatever the item's own time", () => {
    put("new", { at: 9_000 });
    put("old", { at: 1 });
    expect(numbers()).toEqual({ "slack:new": 1, "slack:old": 2 });
    expect(highestArrival(db)).toBe(2);
  });

  test("is a new one after a real change, and the same after a re-sync that changes nothing", () => {
    put("a");
    put("b");
    put("a", { syncedAt: 5_000 });
    expect(numbers()).toEqual({ "slack:a": 1, "slack:b": 2 });
    put("a", { title: "renamed", syncedAt: 6_000 });
    expect(numbers()).toEqual({ "slack:b": 2, "slack:a": 3 });
  });

  test("goes with the item, and is never given out again", () => {
    put("a");
    db.run("DELETE FROM item WHERE id = 'slack:a'");
    expect(numbers()).toEqual({});
    expect(highestArrival(db)).toBe(0);
    put("a");
    expect(numbers()).toEqual({ "slack:a": 2 });
  });

  test("an INSERT that is ignored gives none; one that updates on conflict gives one", () => {
    put("a");
    const insert = (verb: string, tail: string) =>
      db.run(
        `${verb} INTO item (id, service, type, external_id, title, modified_at, synced_at)
         VALUES ('slack:a', 'slack', 'message', 'a', 'other', 1000, 1000) ${tail}`,
      );
    insert("INSERT OR IGNORE", "");
    expect(numbers()).toEqual({ "slack:a": 1 });
    insert("INSERT", "ON CONFLICT(id) DO UPDATE SET title = excluded.title");
    expect(numbers()).toEqual({ "slack:a": 2 });
  });

  test("a replaced row has one number", () => {
    put("a");
    db.run(
      `INSERT OR REPLACE INTO item (id, service, type, external_id, title, modified_at, synced_at)
       VALUES ('slack:a', 'slack', 'message', 'a', 'other', 1000, 1000)`,
    );
    expect(numbers()).toEqual({ "slack:a": 2 });
  });
});

/** The plans of every statement on `item_arrival` that `run` prepares. */
function plansOf(run: () => void): string[][] {
  const seen: string[] = [];
  const query = db.query.bind(db);
  db.query = ((sql: string) => {
    seen.push(sql);
    return query(sql);
  }) as typeof db.query;
  try {
    run();
  } finally {
    db.query = query as typeof db.query;
  }
  const scans = seen.filter((sql) => sql.includes("item_arrival a"));
  return scans.map((sql) =>
    (db.query(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((p) => p.detail),
  );
}

/** Starts at the arrival order and sorts nothing. */
function expectWalk(details: readonly string[], start: string): void {
  expect(details[0]).toContain(start);
  expect(details.filter((d) => d.includes("TEMP B-TREE"))).toEqual([]);
  expect(details.filter((d) => /^SCAN (item|i)\b/.test(d))).toEqual([]);
}

describe("the readers' query plans", () => {
  test("a pass's main scan walks the arrivals by number", () => {
    const plans = plansOf(() => scanArrivals(db, ["slack:message", "github:pr"], 0, 9, 10));
    expect(plans).toHaveLength(1);
    expectWalk(plans[0] ?? [], "USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)");
  });

  test("a catch-up scan seeks one type", () => {
    const plan = db.query(`EXPLAIN QUERY PLAN ${CATCHUP_SCAN_SQL}`).all() as { detail: string }[];
    expectWalk(
      plan.map((p) => p.detail),
      "idx_item_arrival_service_type (service=? AND type=? AND seq>? AND seq<?)",
    );
  });

  test("the pre-mortem seeks one service per tracker", () => {
    const plans = plansOf(() => discoverClosedEpics(db, { after: 0, upTo: 9, batchSize: 10 }));
    expect(plans.length).toBeGreaterThan(1);
    for (const plan of plans) expect(plan[0]).toContain("idx_item_arrival_service_type (service=?");
    for (const plan of plans) expect(plan.filter((d) => /^SCAN (item|i)\b/.test(d))).toEqual([]);
  });

  test("a watcher seeks what arrived of its type", () => {
    insertWatcher(db, {
      name: "w",
      enabled: 1,
      condition_type: "incident_opened",
      condition_json: JSON.stringify({ filter: {} }),
      action_type: "notify",
      action_json: "{}",
      created_at: 1,
    });
    const plans = plansOf(() => evaluateWatchersStartupCatchUp(db, 10, () => {}));
    expect(plans).toHaveLength(1);
    expectWalk(plans[0] ?? [], "idx_item_arrival_type (type=? AND seq>?)");
  });
});
