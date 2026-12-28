import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import { VEC_AVAILABLE } from "./testing/pipeline.test-helpers.ts";
import { compactVectors, compactVectorsDaily } from "./vec-compaction.ts";

const BLOCK = 1024;
const DAY = 24 * 60 * 60 * 1000;
const noSleep = async (): Promise<void> => {};
let db: Database;

/** A different vector for each number, the same one each time. */
function vector(n: number): Float32Array {
  const v = new Float32Array(384);
  for (let i = 0; i < 384; i += 1) v[i] = Math.sin(n * 7.31 + i * (1 + (n % 13)));
  return v;
}

/** Twelve full blocks, then all but every 20th vector deleted. */
function fillSparse(blocks = 12): void {
  db.transaction(() => {
    const add = db.query("INSERT INTO vec_items_384(rowid, embedding) VALUES (?, vec_f32(?))");
    for (let id = 1; id <= blocks * BLOCK; id += 1) add.run(BigInt(id), vector(id));
    const del = db.query("DELETE FROM vec_items_384 WHERE rowid = ?");
    for (let id = 1; id <= blocks * BLOCK; id += 1) if (id % 20 !== 0) del.run(BigInt(id));
  })();
}

const count = (table: string): number =>
  (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const blockCount = (): number => count("vec_items_384_chunks");
const search = (n: number): unknown[] =>
  db
    .query(
      "SELECT rowid, distance FROM vec_items_384 WHERE embedding MATCH vec_f32(?) AND k = 50 ORDER BY distance",
    )
    .all(vector(n));

describe.skipIf(!VEC_AVAILABLE)("moving vectors out of mostly empty blocks", () => {
  beforeEach(() => {
    db = openMigratedMemoryDb();
  });
  afterEach(() => {
    db.close();
  });

  test("fewer blocks, the same vectors under the same rowids, the same results", async () => {
    fillSparse();
    const queries = [3, 500, 9_000];
    const before = queries.map(search);
    const all = db.query("SELECT rowid, embedding FROM vec_items_384 ORDER BY rowid").all();
    expect(blockCount()).toBe(12);

    const result = await compactVectors(db, { sleep: noSleep });

    expect(blockCount()).toBeLessThanOrEqual(2);
    expect(result).toMatchObject({ blocksBefore: 12, blocksAfter: blockCount() });
    expect(db.query("SELECT rowid, embedding FROM vec_items_384 ORDER BY rowid").all()).toEqual(
      all,
    );
    expect(queries.map(search)).toEqual(before);
    expect(await compactVectors(db, { sleep: noSleep })).toBeUndefined();
  });

  test("stopped halfway nothing is lost, and the next pass finishes", async () => {
    fillSparse(14);
    const vectors = count("vec_items_384");
    let groups = 0;
    const first = await compactVectors(db, { sleep: noSleep, shouldStop: () => ++groups > 3 });
    expect(first?.moved).toBeGreaterThan(0);
    expect(count("vec_items_384")).toBe(vectors);
    await compactVectors(db, { sleep: noSleep });
    expect(count("vec_items_384")).toBe(vectors);
    expect(blockCount()).toBeLessThanOrEqual(2);
  });

  test("a vector deleted or replaced between two groups stays as the other writer left it", async () => {
    fillSparse();
    const replaced = vector(99_999);
    let done = false;
    await compactVectors(db, {
      sleep: async () => {
        if (done) return;
        done = true;
        // The vectors of the block being emptied, past the first group.
        for (const id of [1_020, 2_040, 3_060]) {
          db.query("DELETE FROM vec_items_384 WHERE rowid = ?").run(BigInt(id));
        }
        db.query("INSERT INTO vec_items_384(rowid, embedding) VALUES (?, vec_f32(?))").run(
          BigInt(2_040),
          replaced,
        );
      },
    });
    const at = (id: number) =>
      db.query("SELECT embedding FROM vec_items_384 WHERE rowid = ?").get(id) as {
        embedding: Uint8Array;
      } | null;
    expect(at(1_020)).toBeNull();
    expect(at(3_060)).toBeNull();
    expect(at(2_040)?.embedding).toEqual(new Uint8Array(replaced.buffer));
  });

  test("the pause is as long as the work was", async () => {
    fillSparse();
    const pauses: number[] = [];
    await compactVectors(db, {
      sleep: async (ms) => {
        pauses.push(ms);
      },
    });
    expect(pauses.length).toBeGreaterThan(10);
    expect(Math.min(...pauses)).toBeGreaterThanOrEqual(1);
  });

  test("a few sparse blocks, or none, are left alone", async () => {
    expect(await compactVectors(db)).toBeUndefined();
    fillSparse(5);
    expect(await compactVectors(db)).toBeUndefined();
    expect(blockCount()).toBe(5);
  });

  test("another layout of sqlite-vec's own tables: nothing is touched", async () => {
    db.run("DROP TABLE vec_items_384");
    db.run("CREATE TABLE vec_items_384_chunks (chunk_id INTEGER PRIMARY KEY, bytes INTEGER)");
    expect(await compactVectors(db)).toBeUndefined();
  });

  test("at most once a day, also when the clock was set back", async () => {
    fillSparse();
    const now = 1_800_000_000_000;
    expect(await compactVectorsDaily(db, now, { sleep: noSleep })).toBeDefined();
    fillSparseAgain();
    expect(await compactVectorsDaily(db, now + DAY - 1, { sleep: noSleep })).toBeUndefined();
    expect(await compactVectorsDaily(db, now + DAY, { sleep: noSleep })).toBeDefined();
    fillSparseAgain();
    expect(await compactVectorsDaily(db, now - DAY, { sleep: noSleep })).toBeDefined();
  });
});

function fillSparseAgain(): void {
  db.run("DELETE FROM vec_items_384");
  fillSparse();
}
