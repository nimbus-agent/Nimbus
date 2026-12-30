/** The lanes around a change: what was said about it, what prompted it and what depends on it. */

import type { Database } from "bun:sqlite";
import { detectMissingEntityType, detectMissingRelationEmit } from "../_lib/gap-notes.ts";
import { reverseDependsOn } from "../_lib/graph-traversals.ts";
import { findCommitEntity } from "../_lib/why-lookups.ts";
import type { WhyFinding } from "../_lib/why-types.ts";
import { ticketRowsForPr } from "./anchors.ts";
import type { LaneInput, SubAgentResult } from "./lane-types.ts";

/** A change "responds to" an incident well before the 2h deploy-correlation window — 48h is the human-latency window. */
const DRIVER_WINDOW_MS = 48 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Lane 4: discussion
// ---------------------------------------------------------------------------

export function subDiscussion(db: Database, lane: LaneInput): SubAgentResult {
  const targetIds: string[] = [];
  // A commit-message thread genuinely needs the SHA — there is none on the
  // prUrl arm, so this half stays guarded on `lane.blame`.
  const sha = lane.blame?.commitSha;
  if (sha !== undefined) {
    const commit = findCommitEntity(db, sha, lane.subject?.repoRoot ?? "");
    if (commit !== null) targetIds.push(commit.id);
  }

  const pr = lane.pr;
  if (pr !== null) {
    targetIds.push(pr.entityId);
    const ticket = ticketRowsForPr(db, pr.entityId).at(0);
    if (ticket !== undefined) targetIds.push(ticket.entityId);
  }

  // The item itself, on the item arm. Added directly rather than via the PR, because a
  // discussion can mention an issue that no change ever closed — precisely the case where
  // this lane has something to say and no PR to reach it through.
  //
  // It may duplicate the ticket pushed just above, and that is harmless: `targetIds` is
  // spliced into an `IN (...)`, which is set membership, so a repeated id matches the same
  // rows once. (It is NOT de-duplicated first — do not add a `DISTINCT` here believing it
  // is compensating for that.)
  if (lane.itemEntityId !== null) targetIds.push(lane.itemEntityId);

  let rows: Array<{
    id: string;
    title: string;
    body_preview: string | null;
    url: string | null;
    modified_at: number;
  }> = [];
  if (targetIds.length > 0) {
    const placeholders = targetIds.map(() => "?").join(",");
    rows = db
      .query(
        `SELECT m.id AS id, i.title AS title, i.body_preview AS body_preview, i.url AS url,
                i.modified_at AS modified_at
           FROM graph_relation r
           JOIN graph_entity m ON m.id = r.from_id AND m.type = 'message'
           JOIN item i ON i.id = m.external_id
          WHERE r.to_id IN (${placeholders}) AND r.type = 'mentions'
          ORDER BY i.modified_at DESC
          LIMIT 20`,
      )
      .all(...targetIds) as typeof rows;
  }

  if (rows.length === 0) {
    const gap = detectMissingRelationEmit(
      db,
      "mentions",
      "Nimbus records it from chat messages that name the item: connect Slack or Teams with `nimbus connector auth <service>`, then sync.",
    );
    return gap !== null ? { gap } : {};
  }

  return {
    findings: rows.map((r) => ({
      lane: "discussion",
      title: r.title,
      detail: r.body_preview ?? "",
      url: r.url,
      occurredAt: r.modified_at,
      entityId: r.id,
    })),
  };
}

// ---------------------------------------------------------------------------
// Lane 5: driver
// ---------------------------------------------------------------------------

export function subDriver(db: Database, lane: LaneInput): SubAgentResult {
  const missingEntityGap = detectMissingEntityType(db, "incident");
  if (missingEntityGap !== null) return { gap: missingEntityGap };

  const occurredAt = lane.occurredAt;
  if (occurredAt === null) return {};

  const rows = db
    .query(
      `SELECT e.id AS id, e.label AS label, i.url AS url,
              CAST(json_extract(e.metadata, '$.occurredAt') AS INTEGER) AS occurred_at
         FROM graph_entity e
         JOIN item i ON i.id = e.external_id
        WHERE e.type = 'incident'
          AND CAST(json_extract(e.metadata, '$.occurredAt') AS INTEGER) BETWEEN ? AND ?
        ORDER BY occurred_at DESC, e.id ASC
        LIMIT 10`,
    )
    .all(occurredAt - DRIVER_WINDOW_MS, occurredAt) as Array<{
    id: string;
    label: string;
    url: string | null;
    occurred_at: number;
  }>;

  const findings: WhyFinding[] = rows.map((r) => {
    const dep = db
      .query(
        `SELECT d.label AS label
           FROM graph_relation rel
           JOIN graph_entity d ON d.id = rel.from_id AND d.type = 'deployment'
          WHERE rel.to_id = ? AND rel.type = 'correlates_with'
          ORDER BY CASE WHEN json_valid(d.metadata)
                        THEN CAST(json_extract(d.metadata, '$.occurredAt') AS INTEGER) END DESC,
                   d.id ASC
          LIMIT 1`,
      )
      .get(r.id) as { label: string } | null;
    return {
      lane: "driver",
      title: r.label,
      detail:
        dep !== null
          ? `Correlated deployment: ${dep.label}`
          : "No correlated deployment within the 2h correlation window.",
      url: r.url,
      occurredAt: r.occurred_at,
      entityId: r.id,
    };
  });

  // Permanent honesty note: nothing writes an `affects` link, so what this lane
  // lists is close in time (48h window), never shown to be the cause.
  const affectsGap = detectMissingRelationEmit(
    db,
    "affects",
    "Nimbus does not record that. The incidents listed are those from the 48 hours before this change: close in time, not shown to be its cause.",
  );

  const result: SubAgentResult = {};
  if (findings.length > 0) result.findings = findings;
  if (affectsGap !== null) result.gap = affectsGap;
  return result;
}

// ---------------------------------------------------------------------------
// Lane 6: downstream
// ---------------------------------------------------------------------------

const NO_SYMBOLS_DETAIL =
  "No indexed code symbols for this file — enable code_index on the root and sync.";

export function subDownstream(db: Database, lane: LaneInput): SubAgentResult {
  // File-shaped by nature — `agents.impact` already answers this question for
  // a `prUrl`, so a missing file subject here is the shape of the question,
  // not a gap in anyone's index.
  // `change` and `item` alike: neither question ever had a file subject, so a gap
  // here would report something missing that was never asked for. The ref arm keeps
  // its gap, which is why this branches on the arm and not on `subject === null`.
  if (lane.arm !== "ref") return {};
  if (lane.subject === null) {
    return { gap: { category: "missing_relation_emit", detail: NO_SYMBOLS_DETAIL } };
  }

  const symbols = db
    .query(
      `SELECT id, label FROM graph_entity
        WHERE type = 'symbol'
          AND json_extract(metadata, '$.file') = ?
          AND json_extract(metadata, '$.repoRoot') = ?
        LIMIT 20`,
    )
    .all(lane.subject.filePath, lane.subject.repoRoot) as Array<{ id: string; label: string }>;

  if (symbols.length === 0) {
    return { gap: { category: "missing_relation_emit", detail: NO_SYMBOLS_DETAIL } };
  }

  const seen = new Set<string>();
  const findings: WhyFinding[] = [];
  for (const sym of symbols) {
    for (const r of reverseDependsOn(db, [sym.id], 25)) {
      if (seen.has(r.entityId)) continue;
      seen.add(r.entityId);
      findings.push({
        lane: "downstream",
        title: r.label,
        detail: `depends on ${sym.label}`,
        entityId: r.entityId,
        url: null,
        occurredAt: null,
      });
    }
  }

  if (findings.length === 0) {
    return {
      gap: {
        category: "missing_relation_emit",
        detail: "Nothing in the index is recorded as depending on what this file defines.",
        remediation:
          "Nimbus records which package of a workspace depends on which, not which function or file uses another, so what depends on this is not known. Nothing to configure.",
      },
    };
  }
  return { findings };
}
