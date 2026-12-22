/**
 * Listing a record's proposals: finding the record, and storing what derives from it. Inert over the
 * index: the row table stays with `../remediation.ts`, which hands in how to derive and how to show one.
 */
import type { Database } from "bun:sqlite";
import { resolveIncidentRef } from "../incident-id.ts";
import type { IncidentRecordV1 } from "../incident-record-types.ts";
import { getById } from "../incident-store.ts";
import { isAdvisory, listProposals, type ProposalRow, syncProposals } from "../proposal-store.ts";
import type { deriveProposals } from "../proposals.ts";
import { splitPreview } from "../proposals-preview.ts";
import { RemediationError } from "../remediation-guards.ts";
import type { ProposalsPreviewResult, ProposalsResult, ProposalView } from "./types.ts";

export type RecordRef = {
  readonly recordId: string;
  readonly version: number;
  readonly record: IncidentRecordV1;
};

export function requireRecord(db: Database, ref: string): RecordRef {
  const found = resolveIncidentRef(db, ref);
  if (found.kind !== "record") {
    throw new RemediationError(
      "ERR_INCIDENT_NOT_FOUND",
      "no assembled incident record has that id; run nimbus incident show first",
    );
  }
  const row = getById(db, found.recordId);
  if (row === null) {
    throw new RemediationError("ERR_INCIDENT_NOT_FOUND", "the incident record is gone");
  }
  return {
    recordId: row.id,
    version: row.version,
    record: JSON.parse(row.record_json) as IncidentRecordV1,
  };
}

export function createProposalListing(deps: {
  readonly db: Database;
  readonly now: () => number;
  readonly deriveFor: (rec: RecordRef) => ReturnType<typeof deriveProposals>;
  readonly view: (p: ProposalRow) => ProposalView;
  /** The proposals this process is running or undoing, shared with the caller. */
  readonly inFlight: ReadonlySet<string>;
}) {
  const { db, now, deriveFor, view, inFlight } = deps;

  /**
   * Derive, store and return every stored proposal of the record. The owner's terminal listing revives
   * (`revive` true, the default); the desktop's read (IC10b) passes false, so a renderer read never returns a
   * denied, expired, superseded or failed proposal to `proposed` and never renews a TTL.
   */
  function proposals(ref: string, opts: { readonly revive?: boolean } = {}): ProposalsResult {
    return listAndStore(ref, opts.revive !== false);
  }

  /**
   * `incident.proposals { store: false }`: derive and list, storing nothing. The stored proposals as they
   * are (a lapsed `proposed` one reads `expired`) and the derived ones not stored, with the ids storing
   * them would use; none of those can be remediated until a listing stores it.
   */
  function preview(ref: string): ProposalsPreviewResult {
    const rec = requireRecord(db, ref);
    const derived = deriveFor(rec);
    const split = splitPreview(listProposals(db, rec.recordId).map(view), derived.drafts, now());
    const head = { recordId: rec.recordId, version: rec.version, advisory: isAdvisory(db) };
    return { ...head, ...split, unavailable: derived.unavailable };
  }

  /**
   * Derive and store. `revive` is true ONLY for the owner's explicit listing (`proposals`): it returns a derived
   * `expired`, `superseded`, `denied` or `failed` proposal to `proposed` with a fresh TTL. Every other caller
   * (the push, IC5b) stores new and open proposals and leaves the owner's earlier outcome as it is.
   */
  function listAndStore(ref: string, revive: boolean): ProposalsResult {
    const rec = requireRecord(db, ref);
    const derived = deriveFor(rec);
    syncProposals(db, {
      recordId: rec.recordId,
      version: rec.version,
      drafts: derived.drafts,
      nowMs: now(),
      revive,
      live: [...inFlight],
    });
    return {
      recordId: rec.recordId,
      version: rec.version,
      advisory: isAdvisory(db),
      proposals: listProposals(db, rec.recordId).map(view),
      unavailable: derived.unavailable,
    };
  }

  return { proposals, preview, listAndStore };
}
