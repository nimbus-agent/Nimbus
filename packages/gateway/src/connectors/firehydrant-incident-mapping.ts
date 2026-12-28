/** One FireHydrant incident as an index item. Built from the fields named here, so no person it names is kept. Pure. */
import type { SyncUpsertRow } from "./_lib/paginated-sync.ts";
import { asRecord, extractRecords, nonEmptyStringField, numberField } from "./unknown-record.ts";

export const FIREHYDRANT_SERVICE_ID = "firehydrant";
/** A type of its own: on-call, the incident graph and the activity reports read `incident` as PagerDuty's. */
export const FIREHYDRANT_ITEM_TYPE = "response_incident";
const MAX_NAMES = 50;
const MAX_TITLE = 512;

type Fields = Record<string, unknown>;

const timeOf = (value: unknown): number | null => {
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(at) ? null : at;
};

const names = (incident: Fields, key: string): string[] =>
  extractRecords(incident, key)
    .flatMap((r) => nonEmptyStringField(r, "name") ?? [])
    .slice(0, MAX_NAMES);

/** `Post-Incident`, `post_incident` and `postincident` are one phase. */
const phaseKey = (value: unknown): string =>
  typeof value === "string" ? value.toLowerCase().replaceAll(/[^a-z]/g, "") : "";

/** The earliest milestone time of a phase. The organisation names its own milestones, so none is looked for by name. */
function reachedAt(incident: Fields, phase: "postincident" | "closed"): number | null {
  const times = extractRecords(incident, "lifecycle_phases")
    .filter((p) => phaseKey(p["type"]) === phase || phaseKey(p["name"]) === phase)
    .flatMap((p) => extractRecords(p, "milestones"))
    .flatMap((m) => timeOf(m["occurred_at"]) ?? []);
  return times.length === 0 ? null : Math.min(...times);
}

function bodyOf(incident: Fields): string {
  return ["summary", "customer_impact_summary", "description"]
    .flatMap((key) => nonEmptyStringField(incident, key) ?? [])
    .join("\n\n");
}

/** `null`: no id, so nothing to index. */
export function mapFirehydrantIncident(raw: unknown, syncedAt: number): SyncUpsertRow | null {
  const incident = asRecord(raw);
  const id = incident === undefined ? undefined : nonEmptyStringField(incident, "id");
  if (incident === undefined || id === undefined) return null;
  const number = numberField(incident, "number") ?? null;
  const startedAt = timeOf(incident["started_at"]) ?? timeOf(incident["created_at"]);
  const closedAt = reachedAt(incident, "closed");
  const resolvedAt = reachedAt(incident, "postincident");
  const url = nonEmptyStringField(incident, "incident_url");
  const active = incident["active"];
  const tags = incident["tag_list"];
  return {
    service: FIREHYDRANT_SERVICE_ID,
    type: FIREHYDRANT_ITEM_TYPE,
    externalId: id,
    title: (nonEmptyStringField(incident, "name") ?? `Incident ${id}`).slice(0, MAX_TITLE),
    body: bodyOf(incident),
    ...(url?.startsWith("https://") === true ? { url } : {}),
    // FireHydrant gives no time of the last change.
    modifiedAt: closedAt ?? resolvedAt ?? startedAt ?? syncedAt,
    metadata: {
      number,
      severity: nonEmptyStringField(incident, "severity") ?? null,
      priority: nonEmptyStringField(incident, "priority") ?? null,
      milestone: nonEmptyStringField(incident, "current_milestone") ?? null,
      active: typeof active === "boolean" ? active : null,
      started_at: startedAt,
      resolved_at: resolvedAt ?? closedAt,
      closed_at: closedAt,
      services: names(incident, "services"),
      environments: names(incident, "environments"),
      tags: (Array.isArray(tags) ? tags : [])
        .filter((t): t is string => typeof t === "string")
        .slice(0, MAX_NAMES),
    },
    syncedAt,
  };
}
