/** `incident.list`: its filters and the freshness of the sources records come from. */

import { serviceFreshness } from "../../agents/_lib/briefing-sources.ts";
import { listRecords } from "../../incident/incident-store.ts";
import { OUTAGE_RECORDS } from "../../incident/outage-records.ts";
import { anyOwnerRecord, listOwnerRecords } from "../../incident/owner-records.ts";
import { THREAT_SOURCES } from "../../incident/threat-sources.ts";
import { TRIGGER_SERVICES } from "../../incident/trigger-sources.ts";
import { isOwnerWriteKind } from "../_lib/owner-kinds.ts";
import type { ClientKind } from "../server/client-kind.ts";
import { cascadeGroups } from "./cascade.ts";
import {
  INCIDENT_LIST_DEFAULT,
  INCIDENT_LIST_MAX,
  type IncidentRpcCtx,
  IncidentRpcError,
  requireKeys,
  summaryOf,
} from "./context.ts";

type ListParams = {
  readonly cascade: boolean;
  readonly open: boolean;
  readonly service: string | undefined;
  readonly source: string | undefined;
  readonly limit: number;
};

/** Where records come from, for this connection: only the command line and the desktop app are told of threats. */
const sourcesFor = (owner: boolean): readonly string[] =>
  owner ? [...TRIGGER_SERVICES, ...THREAT_SOURCES.map((s) => s.service)] : TRIGGER_SERVICES;

function parseList(raw: unknown, sources: readonly string[]): ListParams {
  const p = requireKeys("incident.list", raw, ["open", "service", "source", "limit", "cascade"]);
  const cascade = p["cascade"];
  if (cascade !== undefined && typeof cascade !== "boolean") {
    throw new IncidentRpcError(-32602, "incident.list: cascade must be a boolean");
  }
  const open = p["open"];
  if (open !== undefined && typeof open !== "boolean") {
    throw new IncidentRpcError(-32602, "incident.list: open must be a boolean");
  }
  const service = p["service"];
  if (
    service !== undefined &&
    (typeof service !== "string" || service === "" || service.length > 128)
  ) {
    throw new IncidentRpcError(-32602, "incident.list: service must be a non-empty string");
  }
  const source = p["source"];
  if (source !== undefined && (typeof source !== "string" || !sources.includes(source))) {
    throw new IncidentRpcError(
      -32602,
      `incident.list: source must be one of ${sources.join(", ")}`,
    );
  }
  const limit = p["limit"] ?? INCIDENT_LIST_DEFAULT;
  if (
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > INCIDENT_LIST_MAX
  ) {
    throw new IncidentRpcError(
      -32602,
      `incident.list: limit must be an integer 1..${String(INCIDENT_LIST_MAX)}`,
    );
  }
  return {
    cascade: cascade === true,
    open: open === true,
    service: service as string | undefined,
    source: source as string | undefined,
    limit,
  };
}

export function list(ctx: IncidentRpcCtx, raw: unknown, kind: ClientKind): unknown {
  const owner = isOwnerWriteKind(kind);
  const from = sourcesFor(owner);
  const f = parseList(raw, from);
  const records = (owner ? listOwnerRecords : listRecords)(ctx.db, {
    limit: f.limit,
    ...(f.open ? { open: true } : {}),
    ...(f.service === undefined ? {} : { service: f.service }),
    ...(f.source === undefined ? {} : { source: f.source }),
  });
  const sources = serviceFreshness(ctx.db, from).map((s) => ({
    service: s.id,
    connected: s.connected,
    lastSyncMs: s.lastSyncMs,
  }));
  let status: "ok" | "none" | "no_data" = "ok";
  if (records.length === 0) {
    const hasRecords = owner
      ? anyOwnerRecord(ctx.db)
      : ctx.db.query(`SELECT 1 AS n FROM ${OUTAGE_RECORDS} LIMIT 1`).get() !== null;
    status = !hasRecords && !sources.some((s) => s.connected) ? "no_data" : "none";
  }
  const base = { status, records: records.map(summaryOf), sources };
  return f.cascade ? { ...base, groups: cascadeGroups(ctx) } : base;
}
