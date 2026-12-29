/** The morning briefing's calendar day and incident lines, read from the index. */

import type { Database } from "bun:sqlite";
import { eventOnDay } from "../../briefing/briefing-day.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import { parseJsonObject } from "../../util/json-object.ts";
import { finiteOrNull } from "../../util/json-values.ts";
import { strOf } from "./briefing-meta.ts";
import type { BriefingDay } from "./briefing-types.ts";
import { selectActiveAssignedIncidents, selectAllActiveIncidents } from "./oncall-queries.ts";
import type { OncallIncident } from "./oncall-types.ts";

/**
 * The morning briefing's reads (Phase 10 MB5). Every function is synchronous, takes `db` and plain
 * parameters, and returns plain data: no clock, no I/O beyond SQLite reads, no provider request.
 *
 * Rows are selected by a cheap COLUMN predicate and their `metadata` is parsed in TypeScript with a
 * `try/catch` (SQLite's `json_extract` raises on bad JSON and its evaluation order is
 * context-dependent), so a row that does not parse is dropped and counted, never fatal. Scans are
 * capped and a hit cap is reported.
 */

export const CALENDAR_SCAN_CAP = 20_000;
const ALL_DAY_SLACK_MS = 2 * 86_400_000;

// ---- calendar -----------------------------------------------------------------------------------

export type CalendarEntry = {
  readonly id: string;
  readonly title: string;
  readonly url: string | null;
  readonly startMs: number;
  readonly endMs: number;
  readonly allDay: boolean;
  readonly tentative: boolean;
  readonly attendeeCount: number | null;
  /** Every service that carried this meeting (a cross-service duplicate is shown once). */
  readonly services: readonly string[];
  /** The title of an earlier timed event this one overlaps, or `null`. */
  readonly overlapsTitle: string | null;
};

export type CalendarDay = {
  readonly rows: readonly CalendarEntry[];
  readonly total: number;
  readonly noTimeCount: number;
  readonly unreadable: number;
  readonly scanned: number;
  readonly capped: boolean;
};

type EventRow = {
  id: string;
  service: string;
  title: string;
  url: string | null;
  metadata: string | null;
};

function eventEntry(
  r: EventRow,
  day: BriefingDay,
  gatewayZone: string,
): CalendarEntry | "notime" | null {
  const meta = parseJsonObject(r.metadata);
  if (meta === null) return null;
  // lane-census: scope=event service=apple,google_calendar,outlook
  const status = (strOf(meta["status"]) ?? "").toLowerCase();
  // lane-census: scope=event service=apple,google_calendar,outlook
  const selfResponse = meta["self_response"];
  if (status === "cancelled" || selfResponse === "declined") return null;
  // lane-census: scope=event service=apple,google_calendar,outlook
  const startMs = finiteOrNull(meta["start_ms"]);
  // lane-census: scope=event service=apple,google_calendar,outlook
  const endMs = finiteOrNull(meta["end_ms"]);
  if (startMs === null || endMs === null) return "notime";
  // lane-census: scope=event service=apple,google_calendar,outlook
  const allDay = meta["all_day"] === true;
  if (!eventOnDay({ startMs, endMs, allDay }, day, gatewayZone)) return null;
  // lane-census: scope=event service=apple,google_calendar,outlook
  const attendees = finiteOrNull(meta["attendee_count"]);
  return {
    id: r.id,
    title: r.title,
    url: r.url,
    startMs,
    endMs,
    allDay,
    tentative: status === "tentative" || selfResponse === "tentative",
    attendeeCount: attendees,
    services: [r.service],
    overlapsTitle: null,
  };
}

function foldKey(e: CalendarEntry): string {
  return `${String(e.startMs)}|${String(e.endMs)}|${e.title.trim().toLowerCase()}`;
}

/** Entries from DIFFERENT services with the same start, end and folded title are one meeting. */
function mergeAcrossServices(entries: readonly CalendarEntry[]): CalendarEntry[] {
  const out: CalendarEntry[] = [];
  const byKey = new Map<string, number>();
  for (const e of entries) {
    const key = foldKey(e);
    const at = byKey.get(key);
    const existing = at === undefined ? undefined : out[at];
    const service = e.services[0] ?? "";
    if (at !== undefined && existing !== undefined && !existing.services.includes(service)) {
      out[at] = { ...existing, services: [...existing.services, service] };
      continue;
    }
    byKey.set(key, out.length);
    out.push(e);
  }
  return out;
}

function byStartThenId(a: CalendarEntry, b: CalendarEntry): number {
  return a.startMs - b.startMs || a.endMs - b.endMs || codeUnitCompare(a.id, b.id);
}

/** Marks each later timed event that intersects an earlier timed one. */
function flagOverlaps(sorted: readonly CalendarEntry[]): CalendarEntry[] {
  const out: CalendarEntry[] = [];
  for (const e of sorted) {
    const clash = e.allDay
      ? undefined
      : out.find((o) => !o.allDay && o.startMs < e.endMs && e.startMs < o.endMs);
    out.push(clash === undefined ? e : { ...e, overlapsTitle: clash.title });
  }
  return out;
}

export function selectCalendarDay(
  db: Database,
  day: BriefingDay,
  gatewayZone: string,
): CalendarDay {
  // The day filter runs BEFORE the scan cap: `modified_at` is the event's update time, not its start,
  // so without it a pile of newer events on other days would push today's meeting out of the scan.
  // A row whose metadata does not parse, or has no numeric start and end, is kept so it is counted.
  // The window is a superset of `eventOnDay` (all-day events are compared by calendar date in the
  // gateway zone, so they get two spare days each side); `eventOnDay` still decides.
  const rows = db
    .query(
      `SELECT id, service, title, url, metadata FROM item
        WHERE type = 'event' AND service IN ('apple','google_calendar','outlook')
          AND CASE
            WHEN NOT json_valid(metadata) THEN 1
            WHEN json_type(metadata, '$.start_ms') IN ('integer','real')
             AND json_type(metadata, '$.end_ms') IN ('integer','real') THEN
              CASE WHEN json_type(metadata, '$.all_day') = 'true'
                THEN json_extract(metadata, '$.start_ms') < ?1 + ?3
                 AND json_extract(metadata, '$.end_ms') >= ?2 - ?3
                ELSE json_extract(metadata, '$.start_ms') < ?1
                 AND json_extract(metadata, '$.end_ms') >= ?2
              END
            ELSE 1
          END
        ORDER BY modified_at DESC, id LIMIT ?4`,
    )
    .all(day.endMs, day.startMs, ALL_DAY_SLACK_MS, CALENDAR_SCAN_CAP + 1) as EventRow[];
  const capped = rows.length > CALENDAR_SCAN_CAP;
  const scanned = capped ? rows.slice(0, CALENDAR_SCAN_CAP) : rows;
  const entries: CalendarEntry[] = [];
  let noTimeCount = 0;
  let unreadable = 0;
  for (const r of scanned) {
    const e = eventEntry(r, day, gatewayZone);
    if (e === "notime") noTimeCount += 1;
    else if (e === null) {
      if (parseJsonObject(r.metadata) === null) unreadable += 1;
    } else entries.push(e);
  }
  const merged = flagOverlaps(mergeAcrossServices(entries).sort(byStartThenId));
  return {
    rows: merged,
    total: merged.length,
    noTimeCount,
    unreadable,
    scanned: scanned.length,
    capped,
  };
}

// ---- incidents ----------------------------------------------------------------------------------

export type IncidentEntry = { readonly incident: OncallIncident; readonly mine: boolean };

/** Mine first (graph edge), then every other active incident, newest first, deduped by id. */
export function selectIncidents(db: Database, personId: string | null): IncidentEntry[] {
  const mine = personId === null ? [] : selectActiveAssignedIncidents(db, personId);
  const mineIds = new Set(mine.map((i) => i.id));
  const others = selectAllActiveIncidents(db).filter((i) => !mineIds.has(i.id));
  return [
    ...mine.map((incident) => ({ incident, mine: true })),
    ...others.map((incident) => ({ incident, mine: false })),
  ];
}
