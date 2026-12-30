import type { Database } from "bun:sqlite";

import { type RelatedThreat, renderRelatedThreats } from "../agents/_lib/threat-record-render.ts";
import { getOwnerRecordOf } from "./owner-records.ts";

/**
 * What belongs to a threat (Phase 12, I75): the findings of an attack sequence, or the sequence a finding is part of.
 * Read from the items each time a record is shown and never stored, because parts join a sequence later.
 */

const SHOWN = 20;

export type RelatedThreats = {
  readonly relation: "parts" | "sequence";
  readonly threats: readonly RelatedThreat[];
  /** How many are not listed. */
  readonly more: number;
  readonly markdown: string;
};

type Row = Omit<RelatedThreat, "recordId">;

/** The threats whose `key` is `value`, the open ones first, then the worst and the newest. */
// lane-census: scope=threat service=guardduty
function threatsWhere(db: Database, key: "$.arn" | "$.sequence_arn", value: string): Row[] {
  return db
    .query<Row, [string, string]>(
      `SELECT id AS itemId, title, url, json_extract(metadata, '$.severity') AS severity,
              json_extract(metadata, '$.state') AS state
         FROM item
        WHERE service = 'guardduty' AND type = 'threat'
          AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, ?) = ? ELSE 0 END
        ORDER BY json_extract(metadata, '$.state') = 'open' DESC,
                 json_extract(metadata, '$.severity_score') DESC, modified_at DESC, id`,
    )
    .all(key, value);
}

// lane-census: scope=threat service=guardduty
function arnsOf(db: Database, itemId: string): { arn: string; sequence: string | null } | null {
  return db
    .query<{ arn: string; sequence: string | null }, [string]>(
      `SELECT json_extract(metadata, '$.arn') AS arn, json_extract(metadata, '$.sequence_arn') AS sequence
         FROM item WHERE id = ? AND CASE WHEN json_valid(metadata) THEN 1 ELSE 0 END`,
    )
    .get(itemId);
}

export function relatedThreats(db: Database, itemId: string): RelatedThreats | null {
  const arns = arnsOf(db, itemId);
  if (arns === null) return null;
  const relation = arns.sequence === null ? "parts" : "sequence";
  const rows =
    arns.sequence === null
      ? threatsWhere(db, "$.sequence_arn", arns.arn)
      : threatsWhere(db, "$.arn", arns.sequence);
  if (rows.length === 0) return null;
  const threats = rows
    .slice(0, SHOWN)
    .map((row) => ({ ...row, recordId: getOwnerRecordOf(db, row.itemId)?.id ?? null }));
  const more = rows.length - threats.length;
  return { relation, threats, more, markdown: renderRelatedThreats(relation, threats, more) };
}
