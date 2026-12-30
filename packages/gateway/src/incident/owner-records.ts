import type { Database } from "bun:sqlite";

import { type IncidentRef, resolveIncidentRef } from "./incident-id.ts";
import {
  getById,
  getByTriggerItem,
  type ListFilter,
  listRecords,
  type RecordRow,
  type VersionRow,
  versionsOf,
} from "./incident-store.ts";
import { isThreatService, THREAT_SOURCES } from "./threat-sources.ts";

/**
 * The incident records with those of security threats (Phase 12, I75). Only for the owner's own command line and desktop
 * app: whoever imports this file asks for the connection's kind first, and static rule D61 lists who may.
 */

const EVERY_RECORD = "incident_record";

export const getOwnerRecord = (db: Database, id: string): RecordRow | null =>
  getById(db, id, EVERY_RECORD);

export const getOwnerRecordOf = (db: Database, triggerItemId: string): RecordRow | null =>
  getByTriggerItem(db, triggerItemId, EVERY_RECORD);

export const listOwnerRecords = (db: Database, f: ListFilter): RecordRow[] =>
  listRecords(db, f, EVERY_RECORD);

export const ownerVersionsOf = (db: Database, recordId: string): VersionRow[] =>
  versionsOf(db, recordId, EVERY_RECORD);

export const anyOwnerRecord = (db: Database): boolean =>
  db.query(`SELECT 1 AS n FROM ${EVERY_RECORD} LIMIT 1`).get() !== null;

export type ThreatRef = {
  readonly kind: "threat";
  readonly itemId: string;
  readonly recordId: string | null;
};

const PAIRS = THREAT_SOURCES.map(() => "(service = ? AND type = ?)").join(" OR ");
const PAIR_VALUES = THREAT_SOURCES.flatMap((s) => [s.service, s.type]);

function threatItemBy(db: Database, column: "id" | "external_id", ref: string): string | null {
  const row = db
    .query(`SELECT id FROM item WHERE ${column} = ? AND (${PAIRS})`)
    .get(ref, ...PAIR_VALUES) as { id: string } | null;
  return row?.id ?? null;
}

/** Like `resolveIncidentRef`, and it knows threats: by record id, item id or the finding's own id. */
export function resolveOwnerRef(db: Database, ref: string): IncidentRef | ThreatRef {
  const stored = getOwnerRecord(db, ref) ?? getOwnerRecordOf(db, ref);
  if (stored !== null && isThreatService(stored.trigger_service)) {
    return { kind: "threat", itemId: stored.trigger_item_id, recordId: stored.id };
  }
  const threat = (itemId: string): ThreatRef => ({
    kind: "threat",
    itemId,
    recordId: getOwnerRecordOf(db, itemId)?.id ?? null,
  });
  const byItem = threatItemBy(db, "id", ref);
  if (byItem !== null) return threat(byItem);
  const other = resolveIncidentRef(db, ref);
  const byFinding = threatItemBy(db, "external_id", ref);
  if (byFinding === null) return other;
  if (other.kind === "none") return threat(byFinding);
  if (other.kind === "ambiguous") {
    return { kind: "ambiguous", candidates: [byFinding, ...other.candidates] };
  }
  if (other.kind === "not_a_trigger") return other;
  const named =
    other.kind === "record" ? (other.joinedFrom ?? other.triggerItemId) : other.triggerItemId;
  return { kind: "ambiguous", candidates: [byFinding, named] };
}
