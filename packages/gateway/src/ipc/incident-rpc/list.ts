/** `incident.list`: its filters and the freshness of the sources records come from. */

import { serviceFreshness } from "../../agents/_lib/briefing-sources.ts";
import { listRecords } from "../../incident/incident-store.ts";
import { OUTAGE_RECORDS } from "../../incident/outage-records.ts";
import { TRIGGER_SERVICES } from "../../incident/trigger-sources.ts";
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

function parseList(raw: unknown): ListParams {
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
  if (
    source !== undefined &&
    (typeof source !== "string" || !TRIGGER_SERVICES.includes(source as never))
  ) {
    throw new IncidentRpcError(
      -32602,
      `incident.list: source must be one of ${TRIGGER_SERVICES.join(", ")}`,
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

export function list(ctx: IncidentRpcCtx, raw: unknown): unknown {
  const f = parseList(raw);
  const records = listRecords(ctx.db, {
    limit: f.limit,
    ...(f.open ? { open: true } : {}),
    ...(f.service === undefined ? {} : { service: f.service }),
    ...(f.source === undefined ? {} : { source: f.source }),
  });
  const sources = serviceFreshness(ctx.db, TRIGGER_SERVICES).map((s) => ({
    service: s.id,
    connected: s.connected,
    lastSyncMs: s.lastSyncMs,
  }));
  let status: "ok" | "none" | "no_data" = "ok";
  if (records.length === 0) {
    const hasRecords = ctx.db.query(`SELECT 1 AS n FROM ${OUTAGE_RECORDS} LIMIT 1`).get() !== null;
    status = !hasRecords && !sources.some((s) => s.connected) ? "no_data" : "none";
  }
  const base = { status, records: records.map(summaryOf), sources };
  return f.cascade ? { ...base, groups: cascadeGroups(ctx) } : base;
}
