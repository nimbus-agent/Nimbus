/** Which edges a re-sync may retire, and in which direction. */

import type { Database } from "bun:sqlite";
import { dbRun } from "../../db/write.ts";
import { CAPTURED_RELATION_TYPES } from "../relationship-graph.ts";

/**
 * Relation types whose two endpoints come from *different* items' syncs.
 * The blanket clear below must not touch them: the entity being cleared is
 * only one endpoint, and the other side is authoritative for the edge.
 * Each emitting sync function clears its own outgoing edges of these types
 * via `clearOutgoingRelationsOfType` immediately before re-emitting them —
 * WITH ONE DELIBERATE EXCEPTION: `reviewed`. Do NOT "fix" `syncReviewGraph`
 * to call `clearOutgoingRelationsOfType(db, personEntityId, "reviewed")`
 * before emitting. A `reviewed` edge's outgoing side is the PERSON, and one
 * reviewer reviews many PRs — clearing that person's outgoing `reviewed`
 * edges before re-emitting would delete every OTHER PR they reviewed, each
 * time any one of their reviews is re-populated (e.g. `nimbus index regraph`
 * would collapse a reviewer's entire history down to whichever review was
 * populated last). `syncReviewGraph` relies on `upsertGraphRelation`'s
 * `ON CONFLICT (from_id, to_id, type)` idempotency instead, and disclosed
 * staleness (a deleted upstream review leaves a stale edge) rather than a
 * clear that would silently destroy unrelated data. See `syncReviewGraph`'s
 * own doc comment for the full rationale.
 * `captured_*` edges are written and deleted only by the capture gate (I28), so the populator
 * must never clear them.
 */
const CROSS_ITEM_RELATION_TYPES: readonly string[] = Object.freeze([
  "resolves",
  "mentions",
  "correlates_with",
  "reviewed",
  ...Object.values(CAPTURED_RELATION_TYPES),
]);

export function clearRelationsTouchingEntity(db: Database, entityId: string): void {
  const placeholders = CROSS_ITEM_RELATION_TYPES.map(() => "?").join(", ");
  dbRun(
    db,
    `DELETE FROM graph_relation
      WHERE (from_id = ? OR to_id = ?)
        AND type NOT IN (${placeholders})`,
    [entityId, entityId, ...CROSS_ITEM_RELATION_TYPES],
  );
}

/**
 * Clear one entity's outgoing edges of a single cross-item relation type.
 * Call this from the *emitting* side before re-emitting, so a reference
 * removed from a PR body or message body disappears from the graph.
 * `clearRelationsTouchingEntity` deliberately skips these types (Task 1),
 * so this is the only thing that retires them.
 */
export function clearOutgoingRelationsOfType(
  db: Database,
  fromId: string,
  relationType: string,
): void {
  dbRun(db, "DELETE FROM graph_relation WHERE from_id = ? AND type = ?", [fromId, relationType]);
}

/**
 * The mirror of `clearOutgoingRelationsOfType`, for a cross-item edge whose
 * *target* decides whether the edge still belongs: an incident that moves in
 * time or changes service must drop the correlations pointing at it, and only
 * the incident's own sync knows that.
 */
export function clearIncomingRelationsOfType(
  db: Database,
  toId: string,
  relationType: string,
): void {
  dbRun(db, "DELETE FROM graph_relation WHERE to_id = ? AND type = ?", [toId, relationType]);
}
