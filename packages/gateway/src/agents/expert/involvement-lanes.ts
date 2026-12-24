/** The lanes that find who took part: reviewed it, resolved the incident or talked about it. */

import type { Database } from "bun:sqlite";
import type { GapNote } from "../_lib/findings.ts";
import {
  detectMissingConnector,
  detectMissingEntityType,
  detectMissingRelationEmit,
  detectMissingRelationToEntityType,
  remediationForEntityType,
} from "../_lib/gap-notes.ts";
import { type ExpertLaneRow, type SubAgentResult, topLaneStream } from "./lane-stream.ts";

/**
 * Resolution-aware probe for the `reviewed` lane.
 *
 * `detectMissingRelationEmit` only checks that *some* `graph_relation` row of
 * type `reviewed` exists — it does not require that row to resolve through
 * the person/pr/item join chain `subPrReviewed`'s real query needs. Without
 * this check, a `reviewed` edge whose `pr` graph_entity has no backing `item`
 * row (or whose `person` graph_entity has no backing `person` row) makes the
 * real query return 0 rows AND makes `detectMissingRelationEmit` report "all
 * clear" — the exact "silently empty instead of explaining itself"
 * regression `subIncidentResolved`'s neighbouring comment (see below) already
 * warns about, here triggered by partial-join failure rather than by zero
 * edges.
 *
 * Returns:
 *   - the "no `reviewed` edges at all" gap if none exist,
 *   - a distinct "edges exist but none resolve" gap if edges exist but the
 *     join chain never completes for any of them (a real indexing gap),
 *   - `null` if at least one edge resolves — the real query's zero-row
 *     result is then just "no match for this search topic", not a data gap.
 */
function detectUnresolvedReviewedRelation(db: Database): GapNote | null {
  const missingEmit = detectMissingRelationEmit(db, "reviewed");
  if (missingEmit !== null) {
    // The shared detail says only that nothing records who reviewed a pull
    // request. Nimbus does record it (`syncReviewGraph`), so say what this probe
    // found, no link at all, and the two states that leave it so: no review is
    // indexed, or the indexed ones name no reviewer or pull request.
    return {
      category: missingEmit.category,
      detail:
        "No pull request is recorded as reviewed by anyone yet: either no review is indexed, or the reviews that are indexed carry no reviewer or no pull request to link.",
      remediation:
        "Sync the GitHub connector so pull request reviews and their authors are indexed.",
    };
  }

  const resolvedRow = db
    .query(
      `SELECT 1 AS n
         FROM graph_relation gr
         JOIN graph_entity  pe  ON pe.id = gr.from_id AND pe.type = 'person'
         JOIN person        p   ON p.id = pe.external_id
         JOIN graph_entity  pre ON pre.id = gr.to_id AND pre.type = 'pr'
         JOIN item          i   ON i.id = pre.external_id
        WHERE gr.type = 'reviewed'
        LIMIT 1`,
    )
    .get() as { n?: number } | null;
  if (resolvedRow !== null) return null;

  return {
    category: "missing_relation_emit",
    detail:
      "Some pull requests are recorded as reviewed, but none with a pull request and a reviewer that are both indexed — the pull requests or the reviewers are not indexed yet.",
    remediation: "Sync the GitHub connector so the reviewed PRs and their authors are indexed.",
  };
}

export function subPrReviewed(db: Database, input: string): SubAgentResult {
  const rows = db
    .query(
      `SELECT
         p.id                           AS person_id,
         COALESCE(p.display_name, p.id) AS display_name,
         i.id                           AS item_id,
         i.title                        AS title,
         i.modified_at                  AS modified_at,
         i.service                      AS service_id
       FROM graph_relation gr
       JOIN graph_entity  pe ON pe.id = gr.from_id AND pe.type = 'person'
       JOIN person        p  ON p.id = pe.external_id
       JOIN graph_entity  pre ON pre.id = gr.to_id AND pre.type = 'pr'
       JOIN item          i  ON i.id = pre.external_id
       WHERE gr.type = 'reviewed'
         AND (i.title LIKE '%' || ? || '%' OR i.body_preview LIKE '%' || ? || '%')
       ORDER BY i.modified_at DESC
       LIMIT 50`,
    )
    .all(input, input) as ExpertLaneRow[];

  if (rows.length === 0) {
    const gap = detectUnresolvedReviewedRelation(db);
    return gap === null ? {} : { gap };
  }

  return topLaneStream(rows, "pr_reviewed", 0.6);
}

/**
 * `person --resolves--> incident` lane, mirroring `subPrReviewed`'s shape:
 * join `graph_relation` -> `graph_entity` (person) -> `person` ->
 * `graph_entity` (incident) -> `item`, filtered on the topic.
 *
 * The `ie.type = 'incident'` join condition is load-bearing: `resolves` is
 * polysemous — `syncPrGraph` also emits `pr -> issue "resolves"`. Scoping the
 * TARGET side to `incident` keeps the two lanes independent even if a future
 * emitter ever puts a `person` on the source side of a non-incident
 * `resolves` edge; today it also matches production reality, since
 * `syncIncidentPersonEdges` is the only emitter of `resolves` edges whose
 * source is a `person` entity (see that function's doc comment).
 */
export function subIncidentResolved(db: Database, input: string): SubAgentResult {
  const rows = db
    .query(
      `SELECT
         p.id                           AS person_id,
         COALESCE(p.display_name, p.id) AS display_name,
         i.id                           AS item_id,
         i.title                        AS title,
         i.modified_at                  AS modified_at,
         i.service                      AS service_id
       FROM graph_relation gr
       JOIN graph_entity  pe ON pe.id = gr.from_id AND pe.type = 'person'
       JOIN person        p  ON p.id = pe.external_id
       JOIN graph_entity  ie ON ie.id = gr.to_id AND ie.type = 'incident'
       JOIN item          i  ON i.id = ie.external_id
       WHERE gr.type = 'resolves'
         AND (i.title LIKE '%' || ? || '%' OR i.body_preview LIKE '%' || ? || '%')
       ORDER BY i.modified_at DESC
       LIMIT 50`,
    )
    .all(input, input) as ExpertLaneRow[];

  if (rows.length === 0) {
    const missingEntityGap = detectMissingEntityType(db, "incident");
    if (missingEntityGap !== null) return { gap: missingEntityGap };
    // `incident` entities existing is necessary but not sufficient: this
    // lane's findings depend on a `resolves` edge targeting an `incident`
    // (person -> incident). Scoped to that endpoint (not
    // `detectMissingRelationEmit`'s any-endpoint probe) because `pr -> issue
    // "resolves"` edges are also real — an unscoped probe would find those
    // and suppress this gap note even though this lane still has nothing,
    // going silently empty instead of explaining why.
    const missingRelationGap = detectMissingRelationToEntityType(
      db,
      "resolves",
      "incident",
      remediationForEntityType("incident"),
    );
    if (missingRelationGap !== null) return { gap: missingRelationGap };
    return {};
  }

  return topLaneStream(rows, "incident_resolved", 0.8);
}

export function subChatMentions(db: Database, input: string): SubAgentResult {
  const rows = db
    .query(
      `SELECT
         p.id                           AS person_id,
         COALESCE(p.display_name, p.id) AS display_name,
         i.id                           AS item_id,
         i.title                        AS title,
         i.modified_at                  AS modified_at,
         i.service                      AS service_id
       FROM item          i
       JOIN graph_entity  ie ON ie.type = 'message' AND ie.external_id = i.id
       JOIN graph_relation gr ON gr.to_id = ie.id AND gr.type = 'posted'
       JOIN graph_entity  pe ON pe.id = gr.from_id AND pe.type = 'person'
       JOIN person        p  ON p.id = pe.external_id
       WHERE i.type = 'message'
         AND (i.title LIKE '%' || ? || '%' OR i.body_preview LIKE '%' || ? || '%')
       ORDER BY i.modified_at DESC
       LIMIT 50`,
    )
    .all(input, input) as ExpertLaneRow[];
  if (rows.length === 0) {
    const gap = detectMissingConnector(db, "slack");
    return gap === null ? {} : { gap };
  }

  return topLaneStream(rows, "chat_post", 0.4);
}
