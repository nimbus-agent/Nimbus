/** What every expert lane returns: the people its rows point at, ranked within the lane. */

import type { Evidence, GapNote } from "../_lib/findings.ts";

export type ExpertEvidenceStream = {
  personId: string;
  displayName: string;
  evidence: Evidence[];
};

export type SubAgentResult = {
  stream?: ExpertEvidenceStream;
  gap?: GapNote;
};

/**
 * The row shape every expert lane's SQL projects. All five lanes select the
 * same six columns under the same aliases; naming the shape once is what lets
 * `topLaneStream` be shared between them.
 */
export type ExpertLaneRow = {
  person_id: string;
  display_name: string;
  item_id: string;
  title: string;
  modified_at: number;
  service_id: string;
};

/** Titles are indexed at full length; an expert brief only ever shows a lead. */
const LANE_TITLE_MAX = 512;

/**
 * Fold one lane's rows into the single person carrying the most evidence in it.
 *
 * Every lane did this identically and inline, differing only in the evidence
 * `type` tag and its `weight` — five copies of the same twenty lines. The tie
 * break is `Array.prototype.sort`'s stability over Map insertion order, i.e.
 * the person whose first matching row came back earliest from the query, which
 * is what the inline copies did and is why the rows must not be re-ordered here.
 */
export function topLaneStream(
  rows: readonly ExpertLaneRow[],
  type: Evidence["type"],
  weight: number,
): SubAgentResult {
  const merged = new Map<string, ExpertEvidenceStream>();
  for (const r of rows) {
    const ev: Evidence = {
      itemId: r.item_id,
      type,
      serviceId: r.service_id,
      title: r.title.slice(0, LANE_TITLE_MAX),
      modifiedAt: r.modified_at,
      weight,
    };
    const existing = merged.get(r.person_id);
    if (existing === undefined) {
      merged.set(r.person_id, {
        personId: r.person_id,
        displayName: r.display_name,
        evidence: [ev],
      });
    } else {
      existing.evidence.push(ev);
    }
  }
  const winner = [...merged.values()].sort((a, b) => b.evidence.length - a.evidence.length)[0];
  return winner === undefined ? {} : { stream: winner };
}
