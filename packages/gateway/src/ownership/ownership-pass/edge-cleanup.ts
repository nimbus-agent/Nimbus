/** Retiring what the previous pass wrote, scoped so one root never wipes another. */

import type { Database } from "bun:sqlite";
import { dbExec, dbRun } from "../../db/write.ts";

/** Temp table holding one root's in-scope `source_file` ids for the duration of
 * that root's clear/re-emit/reap cycle. See `collectFileScopeForRoot`. */
const FILE_SCOPE_TABLE = "ownership_file_scope";

/**
 * Materialize this root's `source_file` scope from OUR OWN `contains` edges.
 *
 * We cannot scope files by `graph_entity.service`. `source_file` entities are
 * SHARED with `syncCodeSymbolGraph`, which builds the byte-identical external id
 * `file:<repoRoot>:<path>` (`graph/graph-populator.ts`) — the convergence is
 * deliberate, so that ownership edges land on the same node as `defined_in` /
 * `in_repo` and a reader can walk symbol → file → owners in one traversal. But
 * `upsertGraphEntityNamespaced` — like the flat `upsertGraphEntity` it replaced
 * on this type — overwrites `service` unconditionally (only `metadata` is
 * namespaced; `label` and `service` stay last-writer-wins by decision D3), so a
 * code-symbol sync flips our marker back to `filesystem`; a `service`-scoped clear would
 * then stop matching the row and leave a `person --owns--> source_file` edge
 * standing with no blame behind it. We therefore write `service: "filesystem"`
 * on files, matching that populator exactly so neither side churns the other's
 * column, and derive file scope from `contains` edges instead — those are
 * exclusively ours, because nothing outside `ownership/` creates a `directory`
 * entity.
 *
 * Collected BEFORE any `contains` edge is deleted, because the clear destroys
 * the very set the reap needs: a file whose blame vanished has no `contains`
 * edge left by reap time and would never be recognised as a candidate.
 *
 * A TEMP TABLE rather than an `IN (?,?,…)` list: a large root can hold tens of
 * thousands of files, which would blow SQLite's bound-variable ceiling. This
 * keeps the clear and the reap as single bulk statements at any repo size.
 */
export function collectFileScopeForRoot(db: Database, rootMarker: string): void {
  dbExec(db, `CREATE TEMP TABLE IF NOT EXISTS ${FILE_SCOPE_TABLE} (id TEXT PRIMARY KEY)`);
  dbRun(db, `DELETE FROM ${FILE_SCOPE_TABLE}`);
  dbRun(
    db,
    `INSERT OR IGNORE INTO ${FILE_SCOPE_TABLE} (id)
       SELECT r.to_id FROM graph_relation r
         JOIN graph_entity d ON d.id = r.from_id
         JOIN graph_entity f ON f.id = r.to_id
        WHERE r.type = 'contains'
          AND d.type = 'directory'
          AND d.service = ?1
          AND f.type = 'source_file'`,
    [rootMarker],
  );
}

/**
 * Retire this root's ownership edges.
 *
 * Directory scoping is an EXACT EQUALITY on
 * `graph_entity.service = 'ownership:<root>'`, never a `LIKE 'dir:<root>:%'`
 * prefix — a `repoRoot` containing `%` or `_` would silently widen a prefix
 * pattern across roots, retiring a NEIGHBOURING root's edges while this root's
 * pass reports success. The marker is safe on directories specifically because
 * this pass is their sole writer.
 *
 * Two statements, because the two entity classes are scoped differently. Every
 * `contains` edge and every directory `owns` edge is anchored to an in-scope
 * `directory`; file `owns` edges are anchored to the pre-collected file scope.
 */
export function clearOwnershipEdgesForRoot(db: Database, rootMarker: string): void {
  dbRun(
    db,
    `DELETE FROM graph_relation
      WHERE type IN ('owns','contains')
        AND (from_id IN (SELECT id FROM graph_entity WHERE type = 'directory' AND service = ?1)
          OR   to_id IN (SELECT id FROM graph_entity WHERE type = 'directory' AND service = ?1))`,
    [rootMarker],
  );
  dbRun(
    db,
    `DELETE FROM graph_relation
      WHERE type = 'owns' AND to_id IN (SELECT id FROM ${FILE_SCOPE_TABLE})`,
  );
}

/**
 * Retire this root's `workspace --tracks_remote--> repo` edge.
 *
 * Scoped by the workspace's EXACT external id (`filesystem:<root>`), which this
 * pass derives from the root path itself, so a re-pointed origin retires the old
 * edge instead of accumulating beside it — a workspace that claims to track two
 * remotes at once is a wrong answer that never self-corrects, and one an
 * edge-COUNT check cannot see, because the new edge is an INSERT rather than an
 * upsert of the old row.
 *
 * `clearOwnershipEdgesForRoot` cannot reach this edge: neither endpoint is a
 * `directory` and neither is in the file scope, and the relation type is not
 * `owns`/`contains`.
 *
 * Called for EVERY root, deliberately OUTSIDE the `remote !== null` branch that
 * re-emits it: a root that loses its remote entirely (`origin` removed, git gone
 * from PATH) must have the edge retired, and that root by definition never
 * enters the branch. Scoping by relation type + the workspace id, rather than by
 * a currently-known repo, is what makes that reachable.
 *
 * The `type = 'tracks_remote'` predicate makes this exclusively ours — the type
 * is introduced by V51 and this pass is its only writer — while the external-id
 * equality keeps one root's clear off every OTHER root's edge.
 */
export function clearRemoteTrackingEdgeForRoot(db: Database, root: string): void {
  dbRun(
    db,
    `DELETE FROM graph_relation
      WHERE type = 'tracks_remote'
        AND from_id IN (SELECT id FROM graph_entity
                         WHERE type = 'workspace' AND external_id = ?1)`,
    [`filesystem:${root}`],
  );
}

/**
 * Retire EVERY `repo --belongs_to--> service` edge, unconditionally, once per
 * pass — the structural twin of `clearServiceOwnershipEdges` below, and it exists
 * for exactly the same reason: remove a `[ci.service.<id>]` binding and the
 * service disappears from `serviceRepoUrns`, so no per-service loop would ever
 * visit it, and the graph would keep asserting the binding forever.
 *
 * BOTH endpoint types are pinned, because `belongs_to` is NOT ours alone:
 * `graph/graph-populator.ts` emits `issue --belongs_to--> repo` and
 * `message --belongs_to--> channel`. A clear on the relation type alone would
 * destroy another populator's edges wholesale. The `repo → service` direction is
 * emitted only here, so pinning both ends makes the delete exclusively ours.
 *
 * Runs ONCE before the root loop rather than per root, because the edge is keyed
 * on the remote repo, not on the root: a root that re-points from repo A to repo
 * B leaves A's edge behind, and no root-scoped predicate can name A.
 */
export function clearRepoServiceEdges(db: Database): void {
  dbRun(
    db,
    `DELETE FROM graph_relation
      WHERE type = 'belongs_to'
        AND from_id IN (SELECT id FROM graph_entity WHERE type = 'repo')
        AND to_id   IN (SELECT id FROM graph_entity WHERE type = 'service')`,
  );
}

/**
 * Retire EVERY `person --owns--> service` edge, unconditionally, once per pass.
 *
 * The root-scoped clear above cannot reach these: a service-ownership edge has a
 * `person` endpoint (`service = 'filesystem'`) and a `service` endpoint
 * (`service = 'nimbus'`), so neither side carries an `ownership:<root>` marker.
 * Left alone the edge survives forever with its last computed share, and the
 * graph keeps asserting someone owns a service long after they stopped touching
 * any of its code — a wrong answer that never self-corrects, and one an
 * edge-COUNT check cannot see, because the re-emit upserts the same row.
 *
 * Wholesale clear-then-re-emit is safe because this pass is the ONLY writer of
 * this edge class, so it owns it outright — the same discipline the root-scoped
 * clear uses.
 *
 * Being UNCONDITIONAL, rather than folded into the per-service emission loop, is
 * load-bearing: it must also retire edges for a service whose config binding was
 * REMOVED, and that service is by definition absent from `serviceWeights`, so
 * the loop would never visit it. Scoping by TARGET ENTITY TYPE rather than by a
 * list of currently-known service ids is what makes that reachable.
 */
export function clearServiceOwnershipEdges(db: Database): void {
  dbRun(
    db,
    `DELETE FROM graph_relation
      WHERE type = 'owns'
        AND to_id IN (SELECT id FROM graph_entity WHERE type = 'service')`,
  );
}

/**
 * Delete this root's `source_file` / `directory` entities that now have NO
 * relations at all. Two statements, because the two types are scoped
 * differently (see `collectFileScopeForRoot`); returns the summed `changes`.
 *
 * The degree-0 test spans EVERY relation type, not just this pass's. A
 * `source_file` may still carry `defined_in` edges from `syncCodeSymbolGraph`,
 * which owns them — and `graph_relation` declares `ON DELETE CASCADE` on both
 * endpoints (`index/graph-v7-sql.ts`), so deleting such an entity either
 * cascades that foreign edge away (whenever `foreign_keys` is ON, as
 * `db/repair.ts` turns it) or leaves a dangling relation row that the repair
 * pass then flags. Both outcomes are another subsystem's data destroyed by a
 * pass that has no claim on it. A degree-0 entity has nothing to cascade,
 * which makes the delete inert beyond the row itself.
 *
 * `NOT EXISTS` rather than `NOT IN`: both are correct here only because
 * `from_id`/`to_id` are `TEXT NOT NULL` (`index/graph-v7-sql.ts`) — a single
 * NULL in a `NOT IN` subquery makes the whole predicate never match, silently
 * reaping nothing. `NOT EXISTS` is immune to that and uses the existing
 * `idx_graph_relation_from` / `_to` indexes.
 */
export function reapOrphansForRoot(db: Database, rootMarker: string): number {
  const dirs = dbRun(
    db,
    `DELETE FROM graph_entity
      WHERE service = ?1
        AND type = 'directory'
        AND NOT EXISTS (SELECT 1 FROM graph_relation r WHERE r.from_id = graph_entity.id)
        AND NOT EXISTS (SELECT 1 FROM graph_relation r WHERE r.to_id   = graph_entity.id)`,
    [rootMarker],
  );
  // Files are scoped by the pre-collected set, not by `service` — see
  // `collectFileScopeForRoot` for why that column is unreliable for this type.
  const files = dbRun(
    db,
    `DELETE FROM graph_entity
      WHERE type = 'source_file'
        AND id IN (SELECT id FROM ${FILE_SCOPE_TABLE})
        AND NOT EXISTS (SELECT 1 FROM graph_relation r WHERE r.from_id = graph_entity.id)
        AND NOT EXISTS (SELECT 1 FROM graph_relation r WHERE r.to_id   = graph_entity.id)`,
  );
  return dirs.changes + files.changes;
}
