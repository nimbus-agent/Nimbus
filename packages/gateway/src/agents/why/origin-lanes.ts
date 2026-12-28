/** The lanes that say where a change came from: authorship, pull request and ticket. */

import type { Database } from "bun:sqlite";
import type { GapNote } from "../_lib/findings.ts";
import { detectMissingRelationEmit, detectMissingRelationToEntityType } from "../_lib/gap-notes.ts";
import { findCommitEntity } from "../_lib/why-lookups.ts";
import type { WhyFinding } from "../_lib/why-types.ts";
import { ticketRowsForPr } from "./anchors.ts";
import type { LaneInput, SubAgentResult } from "./lane-types.ts";

// ---------------------------------------------------------------------------
// Lane 1: authorship
// ---------------------------------------------------------------------------

export function subAuthorship(db: Database, lane: LaneInput): SubAgentResult {
  // Line-level by nature: a `prUrl` question never had a file/line subject to
  // begin with, so that absence is the shape of the question, not a gap in
  // anyone's index — nothing here is actionable on the change arm.
  // `change` and `item` alike: neither question ever had a file subject, so a gap
  // here would report something missing that was never asked for. The ref arm keeps
  // its gap, which is why this branches on the arm and not on `subject === null`.
  if (lane.arm !== "ref") return {};
  if (lane.subject?.lineNo == null) {
    return {
      gap: {
        category: "missing_relation_emit",
        detail: "Cannot anchor authorship: no resolvable file/line subject for this ref.",
      },
    };
  }
  if (lane.blame === null) {
    return {
      gap: {
        category: "missing_relation_emit",
        detail:
          "No blame available for this line (outside an indexed root, not a git repo, or git blame failed).",
      },
    };
  }
  const commit = findCommitEntity(db, lane.blame.commitSha, lane.subject.repoRoot);
  return {
    findings: [
      {
        lane: "authorship",
        title: `${lane.blame.authorName ?? "unknown"} · ${lane.blame.commitSha.slice(0, 12)}`,
        detail: commit?.label ?? lane.blame.commitSha,
        url: null,
        occurredAt: lane.blame.authorTimeMs,
        entityId: commit?.id ?? null,
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Lane 2: pull_request
// ---------------------------------------------------------------------------

/**
 * Resolution-aware probe for the `reviewed` lane — mirrors the shape of
 * `expert/involvement-lanes.ts`'s `detectUnresolvedReviewedRelation`, but scoped to a single
 * PR: unlike its `subPrReviewed` (a free-text topic search across
 * *all* PRs, where "does anything resolve anywhere" is the right question),
 * the `subPullRequest` lane here is already scoped to one resolved
 * `pr.entityId` — its `reviewerRows` query filters `WHERE r.to_id = ?` bound
 * to that PR. A probe that asks "does ANY `reviewed` edge ANYWHERE resolve"
 * would report "all clear" as soon as a *different* PR's edge resolves,
 * silencing a real per-PR failure (a `reviewed` edge on *this* PR with a
 * dangling `from_id` or no matching `person` graph_entity) the moment the
 * graph holds more than one PR's review data. So this probe binds
 * `prEntityId` into the resolution check too, matching `reviewerRows`.
 *
 * `detectMissingRelationEmit` only checks that *some* `graph_relation` row of
 * type `reviewed` exists — it does not require that row to resolve through
 * the person/pr join chain this lane's reviewer query needs. Without this
 * check, a `reviewed` edge on this PR whose `person` graph_entity doesn't
 * exist makes the reviewer query return 0 rows AND makes
 * `detectMissingRelationEmit` report "all clear" — silently empty instead of
 * explaining itself.
 *
 * Returns:
 *   - the "no `reviewed` edges at all" gap if none exist anywhere,
 *   - a distinct "edges exist but none resolve on this PR" gap if edges
 *     exist elsewhere but the join chain never completes for this PR's
 *     `pr.entityId` specifically (a real indexing gap for this PR),
 *   - `null` if at least one edge resolves on this PR — the real query
 *     already surfaced the reviewer in that case.
 */
function detectUnresolvedReviewedRelation(db: Database, prEntityId: string): GapNote | null {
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
        WHERE gr.type = 'reviewed' AND gr.to_id = ?
        LIMIT 1`,
    )
    .get(prEntityId) as { n?: number } | null;
  if (resolvedRow !== null) return null;

  return {
    category: "missing_relation_emit",
    detail:
      "Some pull requests are recorded as reviewed, but none with a pull request and a reviewer that match this one — its reviewers are not indexed yet.",
    remediation:
      "Sync the GitHub connector so this pull request's reviews and their authors are indexed.",
  };
}

export function subPullRequest(db: Database, lane: LaneInput): SubAgentResult {
  const pr = lane.pr;
  if (pr === null) {
    const gap = detectMissingRelationEmit(
      db,
      "merged_as",
      "Nimbus records it when the GitHub connector syncs a merged pull request: run `nimbus connector sync github` for this repository.",
    );
    return gap !== null ? { gap } : {};
  }

  const authorRow = db
    .query(
      `SELECT pe.label AS label
         FROM graph_relation a
         JOIN graph_entity pe ON pe.id = a.from_id AND pe.type = 'person'
        WHERE a.to_id = ? AND a.type = 'authored'
        LIMIT 1`,
    )
    .get(pr.entityId) as { label: string } | null;

  const REVIEWER_DISPLAY_LIMIT = 5;
  const reviewerRows = db
    .query(
      `SELECT DISTINCT pe.label AS label
         FROM graph_relation r
         JOIN graph_entity pe ON pe.id = r.from_id AND pe.type = 'person'
        WHERE r.to_id = ? AND r.type = 'reviewed'
        ORDER BY label
        LIMIT ?`,
    )
    .all(pr.entityId, REVIEWER_DISPLAY_LIMIT) as Array<{ label: string }>;
  const reviewerCountRow = db
    .query(
      `SELECT COUNT(DISTINCT pe.label) AS n
         FROM graph_relation r
         JOIN graph_entity pe ON pe.id = r.from_id AND pe.type = 'person'
        WHERE r.to_id = ? AND r.type = 'reviewed'`,
    )
    .get(pr.entityId) as { n: number } | null;
  const reviewerTotal = reviewerCountRow?.n ?? reviewerRows.length;
  const reviewerOverflow = reviewerTotal - reviewerRows.length;

  const openedBy =
    authorRow !== null ? `Opened by ${authorRow.label}` : "PR author not resolved in the graph.";
  // A total truncated silently is a lie by omission — name the cut, don't
  // hide it. Discloses the overflow inline as ", and N more", the same
  // truncation-disclosure format `packages/cli/src/commands/glossary.ts` uses
  // when rendering a truncated list (the `decisions` agent instead discloses
  // truncation via a separate gap note).
  const reviewerList =
    reviewerRows.map((r) => r.label).join(", ") +
    (reviewerOverflow > 0 ? `, and ${String(reviewerOverflow)} more` : "");
  const detail = reviewerRows.length === 0 ? openedBy : `${openedBy} · Reviewed by ${reviewerList}`;

  const finding: WhyFinding = {
    lane: "pull_request",
    title: `#${pr.number ?? "?"} ${pr.title}`,
    detail,
    url: pr.url,
    occurredAt: pr.modifiedAt,
    entityId: pr.entityId,
  };

  // Reviewers come from `review` items indexed off the GitHub events feed.
  // The gap note now means "no reviews indexed yet anywhere" or "this PR's
  // reviewed edges don't resolve to an indexed reviewer" — never
  // "unimplemented".
  const reviewedGap = detectUnresolvedReviewedRelation(db, pr.entityId);
  return reviewedGap !== null ? { findings: [finding], gap: reviewedGap } : { findings: [finding] };
}

// ---------------------------------------------------------------------------
// Lane 3: ticket
// ---------------------------------------------------------------------------

export function subTicket(db: Database, lane: LaneInput): SubAgentResult {
  const pr = lane.pr;
  if (pr === null) return {};

  // On the item arm the PR was found BY walking `resolves` from this very item, so the
  // item is always in its own ticket list. Listing an issue as a ticket referenced by
  // the change that closed it is circular, not informative — drop it and report what
  // else that PR touched.
  const rows = ticketRowsForPr(db, pr.entityId).filter((r) => r.entityId !== lane.itemEntityId);
  if (rows.length === 0) {
    const gap = detectMissingRelationToEntityType(
      db,
      "resolves",
      "issue",
      "Nimbus records it when a pull request's description names the issue (its number or ticket key): name it there, then sync.",
    );
    return gap !== null ? { gap } : {};
  }

  return {
    findings: rows.map((r) => ({
      lane: "ticket",
      title: `${r.key} ${r.title}`,
      detail: "Referenced from the merged PR.",
      url: r.url,
      occurredAt: r.modifiedAt,
      entityId: r.entityId,
    })),
  };
}
