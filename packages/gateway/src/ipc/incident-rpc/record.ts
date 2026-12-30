/** One record: `incident.get`, `timeline`, `investigate` and `assemble`. */

import { renderCandidates } from "../../agents/_lib/incident-candidates-render.ts";
import { renderCascadeSection } from "../../agents/_lib/incident-render.ts";
import { renderInvestigation } from "../../agents/_lib/investigation-render.ts";
import { IncidentError } from "../../incident/assemble.ts";
import { groupOf } from "../../incident/cascade.ts";
import { readCascade } from "../../incident/cascade-read.ts";
import { type IncidentRef, resolveIncidentRef } from "../../incident/incident-id.ts";
import type { IncidentRecordV1 } from "../../incident/incident-record-types.ts";
import {
  getById,
  getByTriggerItem,
  type RecordRow,
  versionsOf,
} from "../../incident/incident-store.ts";
import { investigateRecord } from "../../incident/investigate.ts";
import { recordCandidates } from "../../incident/record-candidates.ts";
import { readTimeline } from "../../incident/timeline-read.ts";
import { isTriggerService, triggerClassOf } from "../../incident/trigger-sources.ts";
import type { ClientKind } from "../server/client-kind.ts";
import { groupOut } from "./cascade.ts";
import {
  ambiguous,
  type IncidentRpcCtx,
  IncidentRpcError,
  notATrigger,
  parseId,
  readServiceConfigs,
  requireKeys,
  storedRecord,
  summaryOf,
} from "./context.ts";
import { openRiskFor } from "./open-risk.ts";
import { assembleThreatNow, getThreat, refFor } from "./threat.ts";

/** Where one record stands in the live cascade, with the block as `incident show` prints it. */
function cascadeOf(ctx: IncidentRpcCtx, recordId: string): unknown {
  try {
    const view = readCascade(ctx.db, ctx.dependsOn());
    const group = groupOf(view.groups, recordId);
    if (group === null) return null;
    const me = group.members.find((m) => m.recordId === recordId);
    return {
      status: "ok",
      role: me?.role ?? "downstream",
      rootRecordId: group.root,
      group: groupOut(group, view.info),
      truncated: view.truncated,
      markdown: renderCascadeSection(group, recordId, view.info, view.truncated),
    };
  } catch {
    return { status: "unavailable" };
  }
}

/** The deployments that may matter to the record and what happened to them since, as one block. */
function candidatesFor(ctx: IncidentRpcCtx, row: RecordRow): unknown {
  try {
    const record = JSON.parse(row.record_json) as IncidentRecordV1;
    const read = recordCandidates(ctx.db, record, readServiceConfigs(ctx));
    if (read === null) return null;
    return read.status === "unavailable"
      ? read
      : { status: "ok", markdown: renderCandidates(read) };
  } catch {
    return { status: "unavailable" };
  }
}

export function get(ctx: IncidentRpcCtx, raw: unknown, kind: ClientKind): unknown {
  const id = parseId("incident.get", requireKeys("incident.get", raw, ["id"]));
  const ref = refFor(ctx.db, id, kind);
  if (ref.kind === "threat") return getThreat(ctx.db, ref);
  if (ref.kind === "ambiguous") throw ambiguous(ref.candidates);
  if (ref.kind === "not_a_trigger") throw notATrigger(ref.itemId);
  if (ref.kind === "none") return { record: null, reason: "no_item" };
  if (ref.kind === "item") {
    return { record: null, reason: "not_assembled", triggerItemId: ref.triggerItemId };
  }
  const row = getById(ctx.db, ref.recordId);
  if (row === null) return { record: null, reason: "no_item" };
  return {
    record: {
      ...storedRecord(ctx.db, row, versionsOf(ctx.db, row.id)),
      candidates: candidatesFor(ctx, row),
      cascade: cascadeOf(ctx, row.id),
      openRisk: openRiskFor(ctx, row, kind),
    },
    ...(ref.joinedFrom === undefined ? {} : { joinedFrom: ref.joinedFrom }),
  };
}

export function timeline(ctx: IncidentRpcCtx, raw: unknown): unknown {
  const p = requireKeys("incident.timeline", raw, ["id", "version"]);
  const version = p["version"];
  if (
    version !== undefined &&
    (typeof version !== "number" ||
      !Number.isInteger(version) ||
      version < 1 ||
      version > 1_000_000)
  ) {
    throw new IncidentRpcError(-32602, "incident.timeline: version must be a positive integer");
  }
  const ref = resolveIncidentRef(ctx.db, parseId("incident.timeline", p));
  if (ref.kind === "ambiguous") throw ambiguous(ref.candidates);
  if (ref.kind === "not_a_trigger") throw notATrigger(ref.itemId);
  if (ref.kind !== "record") {
    throw new IncidentRpcError(-32602, "ERR_INCIDENT_NOT_FOUND: no record is stored for that id");
  }
  try {
    const out = readTimeline(ctx.db, ref.recordId, version);
    return {
      recordId: out.recordId,
      version: out.version,
      currentVersion: out.currentVersion,
      events: out.timeline.events,
      notes: out.timeline.notes,
    };
  } catch (e) {
    if (e instanceof IncidentError) throw new IncidentRpcError(-32602, `${e.code}: ${e.message}`);
    throw e;
  }
}

/**
 * Assembles and answers the stored row. For an alert that joined another record that is the other record, so
 * the row is read by the item the outcome names, never by the one that was asked for.
 */
async function assembleRow(
  ctx: IncidentRpcCtx,
  triggerItemId: string,
  opts?: { readonly own: true },
): Promise<{ readonly outcome: string; readonly row: RecordRow }> {
  try {
    const out = await ctx.engine.assembleNow(triggerItemId, opts);
    if (out.outcome === "missing") {
      throw new IncidentRpcError(
        -32602,
        "ERR_INCIDENT_NOT_FOUND: the trigger item is no longer in the index",
      );
    }
    const row = getByTriggerItem(ctx.db, out.triggerItemId);
    if (row === null) {
      throw new IncidentRpcError(-32602, "ERR_INCIDENT_NOT_FOUND: no record was stored");
    }
    return { outcome: out.outcome, row };
  } catch (e) {
    if (e instanceof IncidentError) throw new IncidentRpcError(-32602, `${e.code}: ${e.message}`);
    throw e;
  }
}

type NamedRef = Extract<IncidentRef, { kind: "record" | "item" }>;

const isMonitoringService = (service: string | undefined): boolean =>
  service !== undefined && isTriggerService(service) && triggerClassOf(service) === "monitoring";

function notAnAlert(): IncidentRpcError {
  return new IncidentRpcError(
    -32602,
    "ERR_INCIDENT_NOT_AN_ALERT: only an alert of a monitoring tool can be given a record of its own; name the alert itself",
  );
}

/** The alert that is to get a record of its own: a page has one already, and a record id names no alert. */
function alertOf(ctx: IncidentRpcCtx, ref: NamedRef, asked: string): string {
  if (ref.kind === "record" && ref.joinedFrom !== undefined) return ref.joinedFrom;
  const service =
    ref.kind === "record" ? getById(ctx.db, ref.recordId)?.trigger_service : ref.service;
  const namesRecord = ref.kind === "record" && ref.recordId === asked;
  if (namesRecord || !isMonitoringService(service)) {
    throw notAnAlert();
  }
  return ref.triggerItemId;
}

/**
 * `incident.investigate` (IC9a): reads the index for what surrounds one record (Sentry issues of the service,
 * other open records, linked Nimbus actions). A trigger item with no stored record is assembled first, as
 * `incident.assemble` does (an index-only pass). Makes no live call; see `incident/investigate.ts`.
 */
export async function investigate(ctx: IncidentRpcCtx, raw: unknown): Promise<unknown> {
  const ref = resolveIncidentRef(
    ctx.db,
    parseId("incident.investigate", requireKeys("incident.investigate", raw, ["id"])),
  );
  if (ref.kind === "ambiguous") throw ambiguous(ref.candidates);
  if (ref.kind === "not_a_trigger") throw notATrigger(ref.itemId);
  if (ref.kind === "none") {
    throw new IncidentRpcError(-32602, "ERR_INCIDENT_NOT_FOUND: nothing indexed has that id");
  }
  let joinedFrom = ref.kind === "record" ? ref.joinedFrom : undefined;
  let recordId: string;
  if (ref.kind === "record") {
    recordId = ref.recordId;
  } else {
    const { row } = await assembleRow(ctx, ref.triggerItemId);
    recordId = row.id;
    if (row.trigger_item_id !== ref.triggerItemId) joinedFrom = ref.triggerItemId;
  }
  const investigation = investigateRecord(ctx.db, {
    recordId,
    nowMs: (ctx.now ?? Date.now)(),
    serviceConfigs: readServiceConfigs(ctx),
  });
  if (investigation === null) {
    throw new IncidentRpcError(-32602, "ERR_INCIDENT_NOT_FOUND: no record is stored for that id");
  }
  return {
    investigation,
    markdown: renderInvestigation(investigation),
    ...(joinedFrom === undefined ? {} : { joinedFrom }),
  };
}

/** `incident.assemble`; `own: true` gives an alert that joined another record a record of its own. */
export async function assemble(
  ctx: IncidentRpcCtx,
  raw: unknown,
  kind: ClientKind,
): Promise<unknown> {
  const p = requireKeys("incident.assemble", raw, ["id", "own"]);
  const own = p["own"];
  if (own !== undefined && own !== true) {
    throw new IncidentRpcError(-32602, "incident.assemble: own can only be true");
  }
  const id = parseId("incident.assemble", p);
  const ref = refFor(ctx.db, id, kind);
  if (ref.kind === "ambiguous") throw ambiguous(ref.candidates);
  if (ref.kind === "not_a_trigger") throw notATrigger(ref.itemId);
  if (ref.kind === "none") {
    throw new IncidentRpcError(-32602, "ERR_INCIDENT_NOT_FOUND: nothing indexed has that id");
  }
  if (ref.kind === "threat") {
    if (own === true) throw notAnAlert();
    return assembleThreatNow(ctx, ref);
  }
  const { outcome, row } =
    own === true
      ? await assembleRow(ctx, alertOf(ctx, ref, id), { own })
      : await assembleRow(ctx, ref.triggerItemId);
  return { outcome, record: summaryOf(row) };
}
