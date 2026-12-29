/** An incident row as the index stores it, and whether it is still active. */

import { codeUnitCompare } from "../../../util/code-unit-compare.ts";
import { finiteFieldOrNull, textFieldOrNull } from "../../../util/json-values.ts";
import { metadataRecord, stringArrayField } from "../item-metadata.ts";
import type { OncallIncident } from "../oncall-types.ts";

/** The connector id PagerDuty rows and its `sync_state` row are keyed under. */
export const PAGERDUTY_SERVICE = "pagerduty";

/**
 * Whether an incident counts as ACTIVE — the ONE definition, used by every selection path.
 *
 * **A MISSING status counts as active.** `pagerduty-sync.ts` writes `status: status ?? null`, so
 * a payload that carried none leaves `null` here, and the two candidate readings are not
 * symmetric: treating an unknown status as resolved HIDES an incident from the on-call engineer
 * looking for it, while treating it as active shows one extra row they can dismiss in a second.
 * Fail toward showing.
 *
 * Compared case-insensitively. PagerDuty writes lowercase today and nothing in the index enforces
 * that — a connector version, a manual backfill or a future provider writing `Resolved` would
 * otherwise make every closed incident read active, which is the failure that fills this brief
 * with noise until nobody runs it.
 */
export function isActiveIncidentStatus(status: string | null): boolean {
  // `null?.toLowerCase()` is `undefined`, which is not "resolved": a missing status reads ACTIVE.
  return status?.toLowerCase() !== "resolved";
}

export type RawItemRow = {
  id: string;
  service: string;
  title: string;
  url: string | null;
  modified_at: number;
  metadata: string | null;
};

/**
 * Build an {@link OncallIncident} from a raw row, or `null` when the row cannot be trusted.
 *
 * `null` on malformed metadata rather than a partially-populated incident: every downstream lane
 * scopes on `pagerdutyServiceId` and windows on `openedAtMs`, so an incident whose metadata did
 * not parse would silently produce a brief with an unscoped deploy lane and no prior incidents —
 * a page that looks complete and is about nothing.
 */
export function toIncident(r: RawItemRow): OncallIncident | null {
  const meta = metadataRecord(r.metadata);
  if (meta === null) return null;
  return {
    id: r.id,
    title: r.title,
    url: r.url,
    status: textFieldOrNull(meta, "status"),
    severity: textFieldOrNull(meta, "severity"),
    urgency: textFieldOrNull(meta, "urgency"),
    // Re-checked in TypeScript: `json_extract` returns whatever the JSON held, and SQLite orders
    // a string above every number. See `finiteFieldOrNull`.
    openedAtMs: finiteFieldOrNull(meta, "opened_at_ms"),
    pagerdutyServiceId: textFieldOrNull(meta, "pagerduty_service_id"),
    assigneeEmails: stringArrayField(meta, "assignee_emails"),
  };
}

/**
 * Newest by OPENED time first, ties broken by id.
 *
 * The tiebreak is not cosmetic: the first element of this list is the incident `oncall`
 * auto-selects, so an unspecified `SELECT` order would let two runs over an unchanged index brief
 * two different incidents. `codeUnitCompare`, never `localeCompare` — the latter is locale-
 * dependent and would order the same index differently on two machines.
 *
 * An incident with NO `opened_at_ms` sorts LAST regardless of id. It cannot be placed in time at
 * all, and auto-selecting one over an incident that carries a real open time would pick the row
 * we know least about.
 */
export function byOpenedThenId(a: OncallIncident, b: OncallIncident): number {
  if (a.openedAtMs === null && b.openedAtMs === null) return codeUnitCompare(a.id, b.id);
  if (a.openedAtMs === null) return 1;
  if (b.openedAtMs === null) return -1;
  return b.openedAtMs - a.openedAtMs || codeUnitCompare(a.id, b.id);
}

export const INCIDENT_COLUMNS = `i.id, i.service, i.title, i.url, i.modified_at, i.metadata`;
