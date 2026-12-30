/**
 * The one answer to "which deployments could matter to this record?": the stored list, or, for a record from
 * before the list, one worked out now from the index. Both with what happened to each since.
 */

import type { Database } from "bun:sqlite";
import type { ServiceConfig } from "../metrics/dora-config.ts";
import { type Undone, undoneOf } from "./candidate-undone.ts";
import type { CandidateList, GapNote, IncidentRecordV1 } from "./incident-record-types.ts";
import { candidatesOf } from "./lanes/candidates.ts";
import { isThreatService } from "./threat-sources.ts";

export type RecordCandidates = {
  /** `worked_out_now`: the rows may have changed since the incident. */
  readonly status: "stored" | "worked_out_now";
  readonly openedAtMs: number;
  readonly list: CandidateList;
  /** By deployment id. */
  readonly undone: Readonly<Record<string, readonly Undone[]>>;
  /** What the list could not take in. A stored list's are in its record. */
  readonly gaps: readonly GapNote[];
};

/** An old record whose service cannot be looked up in the settings. */
export type CandidatesUnavailable = { readonly status: "unavailable" };

/** `configs` is null when the settings cannot be read. Null for a threat, and without a service or an open time. */
export function recordCandidates(
  db: Database,
  record: IncidentRecordV1,
  configs: ReadonlyMap<string, ServiceConfig> | null,
): RecordCandidates | CandidatesUnavailable | null {
  const openedAtMs = record.trigger.opened.ms;
  const { service } = record.binding;
  if (isThreatService(record.trigger.service) || service === null || openedAtMs === null) {
    return null;
  }
  const withLater = (
    status: RecordCandidates["status"],
    list: CandidateList,
    gaps: readonly GapNote[],
  ): RecordCandidates => ({
    status,
    openedAtMs,
    list,
    undone: Object.fromEntries(list.items.map((c) => [c.deployment.id, undoneOf(db, c)])),
    gaps,
  });
  const stored = record.change.candidates;
  if (stored !== undefined) return withLater("stored", stored, []);
  const cfg = configs?.get(service);
  if (!configs || cfg === undefined) return { status: "unavailable" };
  const { list, gaps } = candidatesOf(db, {
    cfg,
    configs,
    triggerItemId: record.trigger.itemId,
    openedAtMs,
  });
  return withLater("worked_out_now", list, gaps);
}
