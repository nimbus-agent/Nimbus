/** The owner's way to the record of a security threat (Phase 12, I75): what each `incident.*` method answers for one. */

import type { Database } from "bun:sqlite";

import { IncidentError } from "../../incident/assemble.ts";
import { type IncidentRef, resolveIncidentRef } from "../../incident/incident-id.ts";
import {
  getOwnerRecord,
  ownerVersionsOf,
  resolveOwnerRef,
  type ThreatRef,
} from "../../incident/owner-records.ts";
import { relatedThreats } from "../../incident/threat-related.ts";
import { isOwnerWriteKind } from "../_lib/owner-kinds.ts";
import type { ClientKind } from "../server/client-kind.ts";
import { type IncidentRpcCtx, IncidentRpcError, storedRecord, summaryOf } from "./context.ts";

/** What an id names, for this connection: only the command line and the desktop app are told of threats. */
export function refFor(db: Database, id: string, kind: ClientKind): IncidentRef | ThreatRef {
  return isOwnerWriteKind(kind) ? resolveOwnerRef(db, id) : resolveIncidentRef(db, id);
}

/** Refuses a threat where only the record of an outage has an answer, and names the command that has one. */
export function refuseThreat(db: Database, id: unknown, kind: ClientKind): void {
  if (typeof id !== "string" || !isOwnerWriteKind(kind)) return;
  const ref = resolveOwnerRef(db, id.trim());
  if (ref.kind !== "threat") return;
  throw new IncidentRpcError(
    -32602,
    `ERR_INCIDENT_IS_A_THREAT: that is a security threat, and its record has no timeline, proposals, runbooks or drafts; what is known around it: nimbus incident security ${ref.recordId ?? ref.itemId}`,
  );
}

export function getThreat(db: Database, ref: ThreatRef): unknown {
  const row = ref.recordId === null ? null : getOwnerRecord(db, ref.recordId);
  if (row === null) return { record: null, reason: "not_assembled", triggerItemId: ref.itemId };
  return {
    record: {
      ...storedRecord(db, row, ownerVersionsOf(db, row.id)),
      cascade: null,
      openRisk: null,
      related: relatedThreats(db, ref.itemId),
    },
  };
}

export function assembleThreatNow(ctx: IncidentRpcCtx, ref: ThreatRef): unknown {
  if (ctx.threats === undefined) {
    throw new IncidentRpcError(
      -32000,
      "ERR_INCIDENT_THREATS_UNAVAILABLE: this gateway keeps no records of security threats",
    );
  }
  try {
    const out = ctx.threats.assembleNow(ref.itemId);
    const row = out.outcome === "missing" ? null : getOwnerRecord(ctx.db, out.recordId);
    if (row !== null) return { outcome: out.outcome, record: summaryOf(row) };
  } catch (e) {
    if (e instanceof IncidentError) throw new IncidentRpcError(-32602, `${e.code}: ${e.message}`);
    throw e;
  }
  throw new IncidentRpcError(
    -32602,
    "ERR_INCIDENT_NOT_FOUND: the trigger item is no longer in the index",
  );
}
