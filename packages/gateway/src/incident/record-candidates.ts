/**
 * The one answer to "which deployments could matter to this record?": the stored list, or, for a record from
 * before the list, one worked out now from the index. Both with what happened to each since.
 */

import type { Database } from "bun:sqlite";
import type { ServiceConfig } from "../metrics/dora-config.ts";
import { type FindReverts, type Undone, undoneOf } from "./candidate-undone.ts";
import { type CauseMark, causeOf } from "./cause-store.ts";
import { incidentIdFor } from "./incident-id.ts";
import type {
  CandidateList,
  ChangeCandidate,
  GapNote,
  IncidentRecordV1,
} from "./incident-record-types.ts";
import { getById } from "./incident-store.ts";
import { candidatesOf } from "./lanes/candidates.ts";
import { isThreatService } from "./threat-sources.ts";

/** What the owner said was the cause; `olderVersion`: the record has changed since. */
export type OwnerMark = CauseMark & { readonly olderVersion: boolean };

export type RecordCandidates = {
  /** `worked_out_now`: the rows may have changed since the incident. */
  readonly status: "stored" | "worked_out_now";
  readonly openedAtMs: number;
  readonly list: CandidateList;
  /** By deployment id. */
  readonly undone: Readonly<Record<string, readonly Undone[]>>;
  /** What the list could not take in. A stored list's are in its record. */
  readonly gaps: readonly GapNote[];
  readonly mark: OwnerMark | null;
};

/** An old record whose service cannot be looked up in the settings. */
export type CandidatesUnavailable = {
  readonly status: "unavailable";
  readonly mark: OwnerMark | null;
};

function markOf(db: Database, record: IncidentRecordV1): OwnerMark | null {
  const recordId = incidentIdFor(record.trigger.itemId);
  const mark = causeOf(db, recordId);
  if (mark === null) return null;
  const row = getById(db, recordId);
  return { ...mark, olderVersion: row !== null && mark.recordVersion < row.version };
}

/** One entry of the list, as the owner is asked about it. */
export type CauseChoice = {
  readonly deploymentId: string;
  readonly title: string;
  readonly service: string;
  readonly group: ChangeCandidate["group"];
  readonly minutesBefore: number;
  readonly undoneAfterwards: boolean;
};

/** Undone before the alert speaks against a deployment; only afterwards it is more than timing. */
export const undoneAfterwards = (read: RecordCandidates, c: ChangeCandidate): boolean =>
  (read.undone[c.deployment.id] ?? []).some((u) => u.atMs >= read.openedAtMs);

/** In the list's own order: a mark or a later undoing moves nothing, so a number keeps its meaning. */
export function causeChoices(
  read: RecordCandidates | CandidatesUnavailable | null,
): CauseChoice[] | null {
  if (read === null || read.status === "unavailable") return null;
  return read.list.items.map((c) => ({
    deploymentId: c.deployment.id,
    title: c.deployment.title,
    service: c.service,
    group: c.group,
    minutesBefore: c.deployment.minutesBeforeOpen,
    undoneAfterwards: undoneAfterwards(read, c),
  }));
}

/** `configs` is null when the settings cannot be read. Null for a threat, and without a service or an open time. */
export function recordCandidates(
  db: Database,
  record: IncidentRecordV1,
  configs: ReadonlyMap<string, ServiceConfig> | null,
  /** For a caller that reads many records. */
  reverts?: FindReverts,
): RecordCandidates | CandidatesUnavailable | null {
  const openedAtMs = record.trigger.opened.ms;
  const { service } = record.binding;
  if (isThreatService(record.trigger.service) || service === null || openedAtMs === null) {
    return null;
  }
  const mark = markOf(db, record);
  const withLater = (
    status: RecordCandidates["status"],
    list: CandidateList,
    gaps: readonly GapNote[],
  ): RecordCandidates => ({
    status,
    openedAtMs,
    list,
    undone: Object.fromEntries(list.items.map((c) => [c.deployment.id, undoneOf(db, c, reverts)])),
    gaps,
    mark,
  });
  const stored = record.change.candidates;
  if (stored !== undefined) return withLater("stored", stored, []);
  const cfg = configs?.get(service);
  if (!configs || cfg === undefined) return { status: "unavailable", mark };
  const { list, gaps } = candidatesOf(db, {
    cfg,
    configs,
    triggerItemId: record.trigger.itemId,
    openedAtMs,
  });
  return withLater("worked_out_now", list, gaps);
}
