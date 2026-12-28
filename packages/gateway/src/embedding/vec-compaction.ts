import type { Database } from "bun:sqlite";

import { dbRun, dbTransaction } from "../db/write.ts";

/**
 * Gives back the empty slots of `vec_items_384`.
 *
 * sqlite-vec keeps vectors in blocks of 1,024 slots. It fills only the newest block, and frees a block only
 * when its last vector is gone, while a search reads every block that is left. After many re-embeds most
 * blocks hold a few vectors each: the owner's index had 287 blocks where 34 would do.
 *
 * A pass moves the vectors of such blocks into the newest one, each under the rowid it had, so
 * `embedding_chunk.vec_rowid` and `session_memory.vec_rowid` stay right.
 *
 * It reads sqlite-vec's own tables (`_chunks`, `_rowids`), which are no public interface: with any other
 * layout than the one checked here it does nothing.
 */

const TABLE = "vec_items_384";
/** A block with more of its slots in use than this is left alone. */
const SPARSE_AT_MOST = 0.75;
/** A pass is worth it only when it frees this many blocks and this share of all blocks. */
const MIN_FREED_BLOCKS = 8;
const MIN_FREED_SHARE = 0.25;
/** Vectors per transaction: the gateway waits for the write lock no longer than one group takes. */
const GROUP = 50;
const LAST_PASS_KEY = "vec_compaction_last_ms";
const DAY_MS = 24 * 60 * 60 * 1000;

const EXPECTED_COLUMNS: readonly (readonly [string, readonly string[]])[] = [
  [`${TABLE}_chunks`, ["chunk_id", "size"]],
  [`${TABLE}_rowids`, ["rowid", "chunk_id"]],
];

export interface CompactionResult {
  readonly blocksBefore: number;
  readonly blocksAfter: number;
  readonly moved: number;
}

export interface CompactionOptions {
  /** Asked before each group; `true` ends the pass, and the next one goes on from there. */
  readonly shouldStop?: () => boolean;
  readonly sleep?: (ms: number) => Promise<void>;
}

function hasKnownLayout(db: Database): boolean {
  return EXPECTED_COLUMNS.every(([table, wanted]) => {
    const rows = db.query("SELECT name FROM pragma_table_info(?)").all(table) as { name: string }[];
    const names = new Set(rows.map((r) => r.name));
    return wanted.every((column) => names.has(column));
  });
}

function countBlocks(db: Database): number {
  return (db.query(`SELECT COUNT(*) AS n FROM ${TABLE}_chunks`).get() as { n: number }).n;
}

/** The blocks to empty, emptiest first; none when a pass would not free enough. */
function sparseBlocks(db: Database): number[] {
  const blocks = db
    .query(
      `SELECT c.chunk_id AS id, c.size AS size, COUNT(r.rowid) AS used
         FROM ${TABLE}_chunks c LEFT JOIN ${TABLE}_rowids r ON r.chunk_id = c.chunk_id
        GROUP BY c.chunk_id ORDER BY c.chunk_id`,
    )
    .all() as { id: number; size: number; used: number }[];
  const sparse = blocks.slice(0, -1).filter((b) => b.used <= b.size * SPARSE_AT_MOST);
  const needed = sparse.reduce((sum, b) => sum + b.used / b.size, 0);
  const freed = sparse.length - Math.ceil(needed);
  if (freed < MIN_FREED_BLOCKS || freed < blocks.length * MIN_FREED_SHARE) return [];
  return sparse.toSorted((a, b) => a.used - b.used).map((b) => b.id);
}

/** Moves one vector to the newest block. `false` when a re-embed or a delete took it away first. */
function moveVector(db: Database, rowid: number, block: number): boolean {
  const place = db
    .query(`SELECT chunk_id AS block FROM ${TABLE}_rowids WHERE rowid = ?`)
    .get(rowid);
  if ((place as { block: number } | null)?.block !== block) return false;
  const row = db.query(`SELECT embedding FROM ${TABLE} WHERE rowid = ?`).get(rowid) as {
    embedding: Uint8Array;
  } | null;
  if (row === null) return false;
  dbRun(db, `DELETE FROM ${TABLE} WHERE rowid = ?`, [BigInt(rowid)]);
  dbRun(db, `INSERT INTO ${TABLE}(rowid, embedding) VALUES (?, vec_f32(?))`, [
    BigInt(rowid),
    row.embedding,
  ]);
  return true;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** One pass, or `undefined` when there is nothing worth doing. */
export async function compactVectors(
  db: Database,
  options: CompactionOptions = {},
): Promise<CompactionResult | undefined> {
  if (!hasKnownLayout(db)) return undefined;
  const blocks = sparseBlocks(db);
  if (blocks.length === 0) return undefined;
  const { shouldStop = () => false, sleep = defaultSleep } = options;
  const blocksBefore = countBlocks(db);
  let moved = 0;
  for (const block of blocks) {
    const rowids = (
      db.query(`SELECT rowid AS id FROM ${TABLE}_rowids WHERE chunk_id = ?`).all(block) as {
        id: number;
      }[]
    ).map((r) => r.id);
    for (let i = 0; i < rowids.length; i += GROUP) {
      if (shouldStop()) return { blocksBefore, blocksAfter: countBlocks(db), moved };
      const started = performance.now();
      moved += dbTransaction(
        db,
        () => rowids.slice(i, i + GROUP).filter((id) => moveVector(db, id, block)).length,
      );
      // As long a pause as the work took: the gateway's own writes get the lock in between.
      await sleep(Math.max(1, performance.now() - started));
    }
  }
  return { blocksBefore, blocksAfter: countBlocks(db), moved };
}

/** Whether a day has passed since the last pass. A time in the future (the clock was set back) counts as one. */
function isDue(db: Database, now: number): boolean {
  const row = db.query("SELECT value FROM _meta WHERE key = ?").get(LAST_PASS_KEY) as {
    value: string;
  } | null;
  const age = now - Number(row?.value ?? Number.NaN);
  return !(age >= 0 && age < DAY_MS);
}

/** {@link compactVectors}, at most once a day; the time is kept in the database. */
export async function compactVectorsDaily(
  db: Database,
  now: number,
  options: CompactionOptions = {},
): Promise<CompactionResult | undefined> {
  if (!isDue(db, now)) return undefined;
  dbRun(
    db,
    `INSERT INTO _meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [LAST_PASS_KEY, String(now)],
  );
  return compactVectors(db, options);
}
