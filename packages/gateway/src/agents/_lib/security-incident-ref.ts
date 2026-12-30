// What `nimbus incident security <id>` is about: one incident of FireHydrant, PagerDuty, Jira Service Management, Wiz,
// GuardDuty or GitGuardian, or one stored Okta event. Resolved by the IPC handler before the brief starts, so an unknown id is refused.

import type { Database } from "bun:sqlite";

import { THREAT_TYPE } from "../../connectors/guardduty/threat-mapping.ts";
import { asRecord } from "../../connectors/unknown-record.ts";
import { identityEventById } from "../../identity-events/store.ts";
import type { IdentityEvent } from "../../identity-events/types.ts";
import { getOwnerRecord } from "../../incident/owner-records.ts";
import { hardenedPlain } from "./render.ts";
import type { IncidentSubject } from "./security-incident-types.ts";

type ItemSource = Exclude<IncidentSubject["source"], "okta">;
type Meta = Readonly<Record<string, unknown>>;

/** The item type of each source, and where its times, severity and status are. */
const SOURCES: Readonly<
  Record<
    ItemSource,
    { type: string; start: string; end: readonly string[]; severity: string; status: string }
  >
> = {
  firehydrant: {
    type: "response_incident",
    start: "started_at",
    end: ["resolved_at"],
    severity: "severity",
    status: "milestone",
  },
  pagerduty: {
    type: "incident",
    start: "opened_at_ms",
    end: ["resolved_at_ms"],
    severity: "severity",
    status: "status",
  },
  jira: {
    type: "alert",
    start: "opened_at_ms",
    end: ["closed_at_ms"],
    severity: "priority",
    status: "status",
  },
  wiz: {
    type: "issue",
    start: "created_at",
    end: ["resolved_at"],
    severity: "severity",
    status: "status",
  },
  guardduty: {
    type: THREAT_TYPE,
    start: "first_seen_ms",
    end: ["closed_at_ms"],
    severity: "severity",
    status: "state",
  },
  gitguardian: {
    type: "secret_incident",
    start: "date",
    end: ["resolved_at", "ignored_at"],
    severity: "severity",
    status: "status",
  },
};

const isItemSource = (service: string): service is ItemSource => Object.hasOwn(SOURCES, service);

/** The id forms, for a refusal. */
const INCIDENT_ID_HELP =
  "give a FireHydrant or PagerDuty incident, a Jira Service Management alert, a Wiz threat detection, a GuardDuty threat, a GitGuardian incident or an Okta event, as `<service>:<id>` or its own id";

interface ItemRow {
  id: string;
  service: string;
  type: string;
  external_id: string;
  title: string;
  text: string | null;
  modified_at: number;
  metadata: string | null;
}

export type ResolvedIncident =
  | { readonly ok: true; readonly subject: IncidentSubject; readonly event: IdentityEvent | null }
  | { readonly ok: false; readonly message: string };

function metaOf(raw: string | null): Meta {
  try {
    return asRecord(JSON.parse(raw ?? "{}")) ?? {};
  } catch {
    return {};
  }
}

function timeOf(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(at) ? null : at;
}

const wordOf = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

/** A threat has no body: who and where are only in its metadata. */
// lane-census: scope=threat service=guardduty
function peopleAndAddresses(metadata: Meta): readonly string[] {
  const ips = metadata["remote_ips"];
  const all = [metadata["user_name"], metadata["user_session"], ...(Array.isArray(ips) ? ips : [])];
  return all.filter((v) => typeof v === "string");
}

function subjectOfItem(row: ItemRow, source: ItemSource): IncidentSubject {
  const shape = SOURCES[source];
  const metadata = metaOf(row.metadata);
  const start = timeOf(metadata[shape.start]);
  const ended = shape.end.map((key) => timeOf(metadata[key])).find((t) => t !== null);
  return {
    source,
    ref: row.id,
    providerId: row.external_id,
    title: row.title,
    text: [
      row.title,
      row.text ?? "",
      ...(source === "guardduty" ? peopleAndAddresses(metadata) : []),
    ].join("\n"),
    severity: wordOf(metadata[shape.severity]),
    status: wordOf(metadata[shape.status]),
    startedAt: start ?? row.modified_at,
    startKnown: start !== null,
    endedAt: ended ?? null,
    metadata,
  };
}

function subjectOfEvent(event: IdentityEvent): IncidentSubject {
  return {
    source: "okta",
    ref: `okta:${event.uuid}`,
    providerId: event.uuid,
    title: event.eventType,
    text: "",
    severity: event.severity,
    status: event.result,
    startedAt: event.published,
    startKnown: true,
    endedAt: null,
    metadata: {},
  };
}

/** Why an item this brief knows of is not one it takes, or null when it is. */
function notTaken(row: ItemRow): string | null {
  if (!isItemSource(row.service) || SOURCES[row.service].type !== row.type) {
    return `${hardenedPlain(row.id, 256)} is not a security incident this brief takes: ${INCIDENT_ID_HELP}`;
  }
  const isThreat = metaOf(row.metadata)["type"] === "THREAT_DETECTION";
  return row.service === "wiz" && !isThreat
    ? `${hardenedPlain(row.id, 256)} is a Wiz issue but not a threat detection; \`nimbus posture\` ranks those`
    : null;
}

const COLUMNS =
  "id, service, type, external_id, title, COALESCE(body, body_preview) AS text, modified_at, metadata";

/** `#42`: FireHydrant numbers its incidents for people. */
function byNumber(db: Database, wanted: string): ItemRow[] {
  const number = /^#(\d{1,9})$/.exec(wanted)?.[1];
  if (number === undefined) return [];
  return db
    .query(
      `SELECT ${COLUMNS} FROM item WHERE service = 'firehydrant' AND type = 'response_incident'
          AND json_valid(metadata) AND json_extract(metadata, '$.number') = ?`,
    )
    .all(Number(number)) as ItemRow[];
}

function byProviderId(db: Database, wanted: string): ItemRow[] {
  const pairs = Object.entries(SOURCES);
  return db
    .query(
      `SELECT ${COLUMNS} FROM item WHERE external_id = ?
          AND (${pairs.map(() => "(service = ? AND type = ?)").join(" OR ")}) ORDER BY id LIMIT 10`,
    )
    .all(wanted, ...pairs.flatMap(([service, { type }]) => [service, type])) as ItemRow[];
}

export function resolveSecurityIncident(db: Database, wanted: string): ResolvedIncident {
  // `nimbus incident show` names a record; the brief is about the item that opened it.
  const itemId = getOwnerRecord(db, wanted)?.trigger_item_id ?? wanted;
  const byId = db.query(`SELECT ${COLUMNS} FROM item WHERE id = ?`).get(itemId) as ItemRow | null;
  if (byId !== null) {
    const why = notTaken(byId);
    if (why !== null || !isItemSource(byId.service)) return { ok: false, message: why ?? "" };
    return { ok: true, subject: subjectOfItem(byId, byId.service), event: null };
  }
  const items = [...byNumber(db, wanted), ...byProviderId(db, wanted)];
  const taken = items.filter((row) => notTaken(row) === null);
  const event = identityEventById(db, wanted.replace(/^okta:/, ""));
  const names = [...taken.map((r) => r.id), ...(event === null ? [] : [`okta:${event.uuid}`])];
  if (names.length > 1) {
    const which = names.map((n) => hardenedPlain(n, 256)).join(", ");
    return { ok: false, message: `'${hardenedPlain(wanted)}' names more than one: ${which}` };
  }
  if (event !== null) return { ok: true, subject: subjectOfEvent(event), event };
  const [row] = taken;
  if (row !== undefined && isItemSource(row.service)) {
    return { ok: true, subject: subjectOfItem(row, row.service), event: null };
  }
  const [refused] = items;
  const why = refused === undefined ? null : notTaken(refused);
  return {
    ok: false,
    message: why ?? `no incident '${hardenedPlain(wanted)}' is in the index: ${INCIDENT_ID_HELP}`,
  };
}
