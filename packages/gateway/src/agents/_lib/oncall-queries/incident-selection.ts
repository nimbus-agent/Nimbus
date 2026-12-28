/** Which incident an on-call brief is about. */

import type { Database } from "bun:sqlite";
import { connectedSyncTime } from "../../../db/connector-connected.ts";
import type { OncallIncident, OncallSyncFreshness } from "../oncall-types.ts";
import {
  byOpenedThenId,
  INCIDENT_COLUMNS,
  isActiveIncidentStatus,
  PAGERDUTY_SERVICE,
  type RawItemRow,
  toIncident,
} from "./incident-rows.ts";

/**
 * Active incidents assigned to this person, newest first.
 *
 * Reaches the person through `graph_relation` rather than `metadata.assignee_emails`, and the
 * choice matters: `standup.ts`'s `selectIncidentsResponded` already joins these exact tables on
 * these exact edge types, so sharing the path is what keeps `nimbus oncall` and `nimbus standup`
 * from disagreeing about which incidents are mine. Matching on the email array would additionally
 * require resolving a person id back to every address they are indexed under, which
 * `graph-populator.ts` has already done once when it wrote the edge.
 *
 * `assigned` OR `resolves`, matching standup: PagerDuty's `last_status_change_by` produces the
 * latter, and an engineer who acknowledged an incident is on it whether or not the assignment
 * stuck.
 */
export function selectActiveAssignedIncidents(db: Database, personId: string): OncallIncident[] {
  const raw = db
    .query(
      `SELECT DISTINCT ${INCIDENT_COLUMNS}
         FROM graph_relation r
         JOIN graph_entity pe ON pe.id = r.from_id AND pe.type = 'person'
         JOIN graph_entity ie ON ie.id = r.to_id   AND ie.type = 'incident'
         JOIN item i          ON i.id = ie.external_id
        WHERE r.type IN ('assigned', 'resolves')
          AND pe.external_id = ?
          AND i.type = 'incident'`,
    )
    .all(personId) as RawItemRow[];

  return raw
    .map(toIncident)
    .filter((i): i is OncallIncident => i !== null && isActiveIncidentStatus(i.status))
    .sort(byOpenedThenId);
}

/**
 * One incident by its item id, whatever its status.
 *
 * Deliberately NOT status-filtered. This backs `--incident <id>`, where the caller has named the
 * row: refusing to brief a resolved incident they explicitly asked for would be the command
 * second-guessing an instruction, and reading a just-closed incident's deploy and change lanes is
 * a normal thing to want during a postmortem.
 */
export function selectIncidentById(db: Database, itemId: string): OncallIncident | null {
  const raw = db
    .query(`SELECT ${INCIDENT_COLUMNS} FROM item i WHERE i.id = ? AND i.type = 'incident' LIMIT 1`)
    .get(itemId) as RawItemRow | null;
  return raw === null ? null : toIncident(raw);
}

/**
 * The most recently opened incident, whatever its status. Backs the guided tour (`tour.plan`),
 * which shows `oncall --incident <id>` and therefore wants ANY briefable incident, not an active one.
 */
export function selectNewestIncident(db: Database): OncallIncident | null {
  const raw = db
    .query(`SELECT ${INCIDENT_COLUMNS} FROM item i WHERE i.type = 'incident'`)
    .all() as RawItemRow[];
  const sorted = raw
    .map(toIncident)
    .filter((i): i is OncallIncident => i !== null)
    .sort(byOpenedThenId);
  return sorted[0] ?? null;
}

/**
 * Every active PagerDuty incident in the index, newest first (the morning briefing lists the ones
 * not assigned to the owner after their own).
 */
export function selectAllActiveIncidents(db: Database): OncallIncident[] {
  const raw = db
    .query(
      `SELECT ${INCIDENT_COLUMNS}
         FROM item i
        WHERE i.service = '${PAGERDUTY_SERVICE}'
          AND i.type = 'incident'`,
    )
    .all() as RawItemRow[];
  return raw
    .map(toIncident)
    .filter((i): i is OncallIncident => i !== null && isActiveIncidentStatus(i.status))
    .sort(byOpenedThenId);
}

/**
 * Active incidents on any of the given PagerDuty services, newest first.
 *
 * Backs the `--service` path, which is also the only shape an EXTERNAL caller may use — see
 * `ipc/agents-rpc/params-people.ts`'s `requireOncallParams`, where the owner-scoped zero-parameter shape is
 * refused over HTTP/MCP for the reason invariant `I36` refuses a federated file question.
 *
 * An EMPTY service list matches nothing rather than everything. An unbound `IN ()` is a SQL error
 * in most engines and an accident in the rest; here the caller reaching this with no services has
 * a service that maps to no PagerDuty id, and the honest answer is "no incidents I can see", not
 * "every incident in the index".
 */
export function selectActiveIncidentsForPagerdutyServices(
  db: Database,
  pagerdutyServiceIds: readonly string[],
): OncallIncident[] {
  if (pagerdutyServiceIds.length === 0) return [];
  const placeholders = pagerdutyServiceIds.map(() => "?").join(",");
  const raw = db
    .query(
      `SELECT ${INCIDENT_COLUMNS}
         FROM item i
        WHERE i.service = '${PAGERDUTY_SERVICE}'
          AND i.type = 'incident'
          AND json_valid(i.metadata)
          AND json_extract(i.metadata, '$.pagerduty_service_id') IN (${placeholders})`,
    )
    .all(...pagerdutyServiceIds) as RawItemRow[];

  return raw
    .map(toIncident)
    .filter((i): i is OncallIncident => i !== null && isActiveIncidentStatus(i.status))
    .sort(byOpenedThenId);
}

/**
 * How stale the PagerDuty index is.
 *
 * This qualifies the SELECTION, not merely a count, which is why it is a first-class lane rather
 * than a footnote: `metadata.status` is only as current as this timestamp, so a brief assembled
 * from a six-hour-old sync may be about an incident that closed five hours ago.
 * `metrics/dora.ts` records the same dependency for its own reasons.
 *
 * The two null cases are kept apart because their fixes are opposite — see
 * {@link OncallSyncFreshness.reason}. `db/index-health.ts` splits them the same way.
 */
export function readPagerdutySyncFreshness(db: Database, nowMs: number): OncallSyncFreshness {
  const { connected, lastSyncMs: last } = connectedSyncTime(db, PAGERDUTY_SERVICE);

  if (!connected) return { lastSyncMs: null, ageMs: null, reason: "no_sync_record" };
  if (last === null || !Number.isFinite(last)) {
    return { lastSyncMs: null, ageMs: null, reason: "never_synced" };
  }
  // Clamped at zero: a clock step or a sync row written by a machine running ahead would
  // otherwise report a NEGATIVE age, which renders as "synced in -3 minutes" in a brief someone
  // reads under pressure.
  return { lastSyncMs: last, ageMs: Math.max(0, nowMs - last), reason: null };
}
