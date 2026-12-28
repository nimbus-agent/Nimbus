/** Opening the index corrects what earlier versions stored wrong, and never fails on it. */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { upsertGraphEntity } from "../../graph/relationship-graph.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { openGatewaySqlite } from "./index-boot.ts";

const SENT = Date.UTC(2025, 7, 30, 10, 28, 52);
const SYNCED = Date.UTC(2026, 11, 26, 14, 19, 3);

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nimbus-index-boot-older-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function open(errors: string[] = []) {
  const stops: Array<() => void> = [];
  const { db } = openGatewaySqlite(root, stops, {
    info: () => {},
    error: (m: unknown) => void errors.push(String(m)),
  });
  return {
    db,
    close: () => {
      for (const stop of stops) stop();
      db.close();
    },
  };
}

const OLDER = [
  {
    what: "a Discord message dated by its sync",
    store: (db: Database): void =>
      upsertIndexedItem(db, {
        service: "discord",
        type: "message",
        externalId: `1:${String(BigInt(SENT - 1_420_070_400_000) << 22n)}`,
        title: "t",
        bodyPreview: "t",
        modifiedAt: SYNCED,
        metadata: {},
        syncedAt: SYNCED,
      }),
    refuse: "BEFORE UPDATE OF modified_at ON item",
    read: "SELECT modified_at AS at FROM item",
    wrong: [{ at: SYNCED }],
    right: [{ at: SENT }],
  },
  {
    what: "a function that is gone from the code but not from the graph",
    store: (db: Database): void => {
      upsertGraphEntity(db, { type: "symbol", externalId: "filesystem:sym:gone", label: "gone" });
      db.run("DELETE FROM _meta WHERE key = 'symbols_without_item_dropped'");
    },
    refuse: "BEFORE DELETE ON graph_entity",
    read: "SELECT label FROM graph_entity",
    wrong: [{ label: "gone" }],
    right: [],
  },
];

describe.each(OLDER)("$what", ({ store, refuse, read, wrong, right }) => {
  function reopened(prepare: (db: Database) => void): { rows: unknown[]; errors: string[] } {
    const errors: string[] = [];
    const first = open();
    prepare(first.db);
    first.close();
    const second = open(errors);
    const rows = second.db.query(read).all();
    second.close();
    return { rows, errors };
  }

  it("is corrected at the next start", () => {
    expect(reopened(store)).toEqual({ rows: right, errors: [] });
  });

  it("opens all the same when that fails, says so, and tries again at the start after", () => {
    const failed = reopened((db) => {
      store(db);
      db.run(`CREATE TRIGGER refuse ${refuse} BEGIN SELECT RAISE(ABORT, 'no'); END`);
    });
    expect(failed).toEqual({ rows: wrong, errors: [expect.stringContaining("no")] });
    expect(reopened((db) => void db.run("DROP TRIGGER refuse"))).toMatchObject({ rows: right });
  });
});
