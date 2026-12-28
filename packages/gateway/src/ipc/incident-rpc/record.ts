/** One record: `incident.get`, `timeline`, `investigate` and `assemble`. */

import { renderCascadeSection } from "../../agents/_lib/incident-render.ts";
import { renderInvestigation } from "../../agents/_lib/investigation-render.ts";
import { IncidentError } from "../../incident/assemble.ts";
import { groupOf } from "../../incident/cascade.ts";
import { readCascade } from "../../incident/cascade-read.ts";
import { resolveIncidentRef } from "../../incident/incident-id.ts";
import type { IncidentRecordV1 } from "../../incident/incident-record-types.ts";
import {
  getById,
  getByTriggerItem,
  type RecordRow,
  versionsOf,
} from "../../incident/incident-store.ts";
import { investigateRecord } from "../../incident/investigate.ts";
import { readTimeline } from "../../incident/timeline-read.ts";
import type { ServiceConfig } from "../../metrics/dora-config.ts";
import type { ClientKind } from "../server/client-kind.ts";
import { groupOut } from "./cascade.ts";
import {
  ambiguous,
  type IncidentRpcCtx,
  IncidentRpcError,
  notATrigger,
  parseId,
  requireKeys,
  summaryOf,
} from "./context.ts";
import { openRiskFor } from "./open-risk.ts";

function parseRecord(row: RecordRow): IncidentRecordV1 | null {
  try {
    return JSON.parse(row.record_json) as IncidentRecordV1;
  } catch {
    return null;
  }
}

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

export function get(ctx: IncidentRpcCtx, raw: unknown, kind: ClientKind): unknown {
  const ref = resolveIncidentRef(
    ctx.db,
    parseId("incident.get", requireKeys("incident.get", raw, ["id"])),
  );
  if (ref.kind === "ambiguous") throw ambiguous(ref.candidates);
  if (ref.kind === "not_a_trigger") throw notATrigger(ref.itemId);
  if (ref.kind === "none") return { record: null, reason: "no_item" };
  if (ref.kind === "item") {
    return { record: null, reason: "not_assembled", triggerItemId: ref.triggerItemId };
  }
  const row = getById(ctx.db, ref.recordId);
  if (row === null) return { record: null, reason: "no_item" };
  const stillIndexed =
    ctx.db.query("SELECT 1 AS n FROM item WHERE id = ?").get(row.trigger_item_id) !== null;
  return {
    record: {
      summary: summaryOf(row),
      record: parseRecord(row),
      markdown: row.markdown,
      versions: versionsOf(ctx.db, row.id).map((v) => ({
        version: v.version,
        assembledAtMs: v.assembled_at_ms,
        sha256: v.record_sha256,
      })),
      triggerStillIndexed: stillIndexed,
      cascade: cascadeOf(ctx, row.id),
      openRisk: openRiskFor(ctx, row, kind),
    },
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

function readServiceConfigs(ctx: IncidentRpcCtx): ReadonlyMap<string, ServiceConfig> | null {
  try {
    return ctx.serviceConfigs === undefined ? null : ctx.serviceConfigs();
  } catch {
    return null;
  }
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
  let recordId: string;
  if (ref.kind === "record") {
    recordId = ref.recordId;
  } else {
    try {
      await ctx.engine.assembleNow(ref.triggerItemId);
    } catch (e) {
      if (e instanceof IncidentError) throw new IncidentRpcError(-32602, `${e.code}: ${e.message}`);
      throw e;
    }
    const row = getByTriggerItem(ctx.db, ref.triggerItemId);
    if (row === null) {
      throw new IncidentRpcError(-32602, "ERR_INCIDENT_NOT_FOUND: no record was stored");
    }
    recordId = row.id;
  }
  const investigation = investigateRecord(ctx.db, {
    recordId,
    nowMs: (ctx.now ?? Date.now)(),
    serviceConfigs: readServiceConfigs(ctx),
  });
  if (investigation === null) {
    throw new IncidentRpcError(-32602, "ERR_INCIDENT_NOT_FOUND: no record is stored for that id");
  }
  return { investigation, markdown: renderInvestigation(investigation) };
}

export async function assemble(ctx: IncidentRpcCtx, raw: unknown): Promise<unknown> {
  const ref = resolveIncidentRef(
    ctx.db,
    parseId("incident.assemble", requireKeys("incident.assemble", raw, ["id"])),
  );
  if (ref.kind === "ambiguous") throw ambiguous(ref.candidates);
  if (ref.kind === "not_a_trigger") throw notATrigger(ref.itemId);
  if (ref.kind === "none") {
    throw new IncidentRpcError(-32602, "ERR_INCIDENT_NOT_FOUND: nothing indexed has that id");
  }
  try {
    const out = await ctx.engine.assembleNow(ref.triggerItemId);
    if (out.outcome === "missing") {
      throw new IncidentRpcError(
        -32602,
        "ERR_INCIDENT_NOT_FOUND: the trigger item is no longer in the index",
      );
    }
    const row = getByTriggerItem(ctx.db, ref.triggerItemId);
    if (row === null) {
      throw new IncidentRpcError(-32602, "ERR_INCIDENT_NOT_FOUND: no record was stored");
    }
    return { outcome: out.outcome, record: summaryOf(row) };
  } catch (e) {
    if (e instanceof IncidentError) {
      throw new IncidentRpcError(-32602, `${e.code}: ${e.message}`);
    }
    throw e;
  }
}
