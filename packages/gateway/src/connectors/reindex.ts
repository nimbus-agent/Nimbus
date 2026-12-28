import type { Database } from "bun:sqlite";
import { dbRun, dbTransaction, escapeIdentifier } from "../db/write.ts";
import { SUPPORTED_EMBEDDING_DIMS } from "../embedding/routing.ts";
import { refreshStoredItemFingerprints } from "../guard/fingerprints.ts";
import { BODY_PREVIEW_MAX, clampBody } from "../index/body-caps.ts";
import type { LocalIndex } from "../index/local-index.ts";

export type ReindexDepth = "metadata_only" | "summary" | "full";

export type ReindexInput = {
  index: LocalIndex;
  service: string;
  depth: ReindexDepth;
};

export type ReindexResult = {
  itemsAffected: number;
  depth: ReindexDepth;
  mode: "deepen" | "shallow" | "same";
  /** False when the name is no configured connector: there is no later sync to save it for. */
  depthSaved: boolean;
};

/**
 * `vec_items_<dims>` are sqlite-vec virtual tables that may be entirely
 * absent when the extension failed to load on this install (see
 * `index/sqlite-vec-load.ts` / the `*_NO_VEC_*` migration variants) — in that
 * case there is nothing to erase there and the delete is a legitimate no-op.
 * Any OTHER failure (corrupt DB, disk full, etc.) must not be swallowed: a
 * masked real error would let the caller believe erasure succeeded when it
 * did not.
 */
function isMissingVecTableError(err: unknown, table: string): boolean {
  return (
    err instanceof Error &&
    new RegExp(String.raw`no such table:\s*${table}\b`, "i").test(err.message)
  );
}

/** Erases the chunks and vectors of these items: they hold the text that was indexed. */
function eraseEmbeddings(db: Database, itemIds: readonly string[]): void {
  for (const id of itemIds) {
    // Read each chunk's OWN vec_rowid + dims before the chunk row is gone.
    // vec_rowid is a table-wide monotonic counter (embedding/pipeline.ts)
    // unrelated to item.rowid — the item's own rowid must never be used
    // to key a vec table delete (that was bug #2: it either misses the
    // redacted item's real vectors or corrupts an unrelated item's).
    const chunks = db
      .query(`SELECT vec_rowid, dims FROM embedding_chunk WHERE item_id = ?`)
      .all(id) as Array<{ vec_rowid: number | null; dims: number }>;

    dbRun(db, `DELETE FROM embedding_chunk WHERE item_id = ?`, [id]);

    // PRIMARY erasure mechanism (not the loop below): the `DELETE FROM
    // embedding_chunk` above already fires the dims-aware
    // `AFTER DELETE ON embedding_chunk` triggers —
    // `embedding_chunk_ad_delete_vec384` (index/embedding-v6-sql.ts) and
    // `embedding_chunk_ad_delete_vec1536` (index/vec-items-1536-v30-sql.ts)
    // — which delete the matching vec row via `OLD.vec_rowid` for each
    // chunk row just removed. By the time we reach the loop below, a
    // healthy database has already erased every vector.
    //
    // The loop is deliberate defence-in-depth, not the erasure mechanism:
    // it re-derives each chunk's own vec_rowid/dims (captured above,
    // before the delete) and issues the same delete again in case a
    // future migration alters or drops one of those triggers. In a
    // healthy database every one of its deletes is an expected 0-row
    // no-op. Do not "simplify" it away because it looks like it does
    // nothing — and equally, do not treat it as what makes erasure work.
    for (const chunk of chunks) {
      if (chunk.vec_rowid === null || !SUPPORTED_EMBEDDING_DIMS.has(chunk.dims)) {
        continue;
      }
      // `chunk.dims` is constrained to SUPPORTED_EMBEDDING_DIMS just above,
      // so this can only ever resolve to a real, known vec table name —
      // never caller-influenced interpolation. Still routed through
      // escapeIdentifier() below: I9 applies unconditionally, not only
      // where a particular call site looks unexploitable.
      const vecTable = `vec_items_${chunk.dims}`;
      try {
        dbRun(db, `DELETE FROM ${escapeIdentifier(vecTable)} WHERE rowid = ?`, [chunk.vec_rowid]);
      } catch (err) {
        if (!isMissingVecTableError(err, vecTable)) {
          throw err;
        }
      }
    }
  }
}

/** Nothing of an item's text stays. Returns the items that had some. */
function eraseBodies(db: Database, service: string): string[] {
  // Matches an item that either still has body text to strip OR already
  // has embedding_chunk rows to erase. The second arm is load-bearing:
  // an item whose body/body_preview were already nulled by an OLDER,
  // broken metadata_only run (CodeRabbit #1026) would otherwise never
  // match again, permanently orphaning its embedding_chunk plaintext —
  // exactly the population that already asked for erasure and didn't
  // get it. A re-run of metadata_only must be able to repair them.
  const items = db
    .query(
      `SELECT id FROM item
       WHERE service = ?
         AND (
           (body IS NOT NULL AND body <> '')
           OR (body_preview IS NOT NULL AND body_preview <> '')
           OR EXISTS (SELECT 1 FROM embedding_chunk c WHERE c.item_id = item.id)
         )`,
    )
    .all(service) as Array<{ id: string }>;
  dbRun(
    db,
    `UPDATE item SET body = NULL, body_preview = NULL, body_complete = 0 WHERE service = ?`,
    [service],
  );
  return items.map((i) => i.id);
}

/**
 * Bodies become what a sync at `summary` stores: the first `BODY_PREVIEW_MAX` code units, never
 * complete. Returns the items that were longer; the backfill embeds them again from the short text.
 */
function clampBodies(db: Database, service: string): string[] {
  // Bytes, which are never fewer than code units: `length()` counts code points, which can be.
  const candidates = db
    .query(`SELECT id FROM item WHERE service = ? AND length(CAST(body AS BLOB)) > ?`)
    .all(service, BODY_PREVIEW_MAX) as Array<{ id: string }>;
  const read = db.query(`SELECT body FROM item WHERE id = ?`);
  const clamped: string[] = [];
  for (const { id } of candidates) {
    const { body } = read.get(id) as { body: string };
    if (body.length > BODY_PREVIEW_MAX) {
      const short = clampBody(body, BODY_PREVIEW_MAX);
      dbRun(db, `UPDATE item SET body = ?, body_preview = ? WHERE id = ?`, [short, short, id]);
      clamped.push(id);
    }
  }
  dbRun(db, `UPDATE item SET body_complete = 0 WHERE service = ?`, [service]);
  return clamped;
}

/** Later syncs read the depth from here. A name that is no configured connector gets no row. */
function saveDepth({ index, service, depth }: ReindexInput): boolean {
  if (index.persistedConnectorStatuses(service).length === 0) {
    return false;
  }
  index.setConnectorDepth(service, depth);
  return true;
}

/**
 * Saves the depth for later syncs, and takes away stored text that is above it.
 *
 * Synchronous on purpose: every step is a synchronous `bun:sqlite` call, so a failure surfaces as
 * a throw at the call site (one inside the `dbTransaction` below rolls the whole erasure back).
 */
export function reindexConnector(input: ReindexInput): ReindexResult {
  const { service, depth } = input;
  const db = input.index.rawDb;
  if (depth === "full") {
    return { itemsAffected: 0, depth, mode: "deepen", depthSaved: saveDepth(input) };
  }
  let depthSaved = false;
  let itemIds: string[] = [];
  // The items are selected INSIDE the transaction that changes them (CodeRabbit #1026): read
  // outside, a concurrent write could land between, and its text would lose its row here but keep
  // its chunks. `dbTransaction` runs its callback synchronously, so reading both after it is no race.
  dbTransaction(db, () => {
    depthSaved = saveDepth(input);
    itemIds = depth === "metadata_only" ? eraseBodies(db, service) : clampBodies(db, service);
    // The body-derived fingerprints go with the bodies (title and metadata still count).
    refreshStoredItemFingerprints(db, itemIds);
    eraseEmbeddings(db, itemIds);
  });
  if (itemIds.length > 0) {
    // I4: `hitlStatus` is consent-gate output only. This row was written as `"approved"`, but
    // it can ONLY be emitted on a path where the gate was never entered: `ipc/reindex-rpc.ts`
    // calls `toolExecutor.gate()` for `depth === "full"` alone, and the `full` branch returns
    // `mode: "deepen"` with `itemsAffected: 0`, so the `itemIds.length > 0` arm above belongs
    // exclusively to `metadata_only` / `summary`. The row therefore recorded a consent decision
    // that never happened, inside the verified audit chain — the S1-F5 / chain C6 shape.
    //
    // `not_required` is the accurate value, as in `federation.requestApproval`: the operation is
    // owner-initiated and administrative, so no consent was sought and none was given. If this
    // path is ever gated, the value must come from `gate()`, not from here.
    input.index.recordAudit({
      actionType: "data.minimization.prune",
      hitlStatus: "not_required",
      actionJson: JSON.stringify({
        connector: input.service,
        items_affected: itemIds.length,
        depth: input.depth,
      }),
      timestamp: Date.now(),
    });
  }
  return { itemsAffected: itemIds.length, depth, mode: "shallow", depthSaved };
}
