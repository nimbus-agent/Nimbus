/** What surrounds an incident: the deployment before it, messages and earlier incidents. */

import type { Database } from "bun:sqlite";
import { codeUnitCompare } from "../../../util/code-unit-compare.ts";
import { finiteNumberField, metadataRecord, nonEmptyStringField } from "../item-metadata.ts";
import type { OncallDeployment, OncallMessage, OncallPriorIncident } from "../oncall-types.ts";
import {
  INCIDENT_COLUMNS,
  isActiveIncidentStatus,
  PAGERDUTY_SERVICE,
  type RawItemRow,
} from "./incident-rows.ts";

/**
 * ABSOLUTE epoch bounds, half-open `[fromMs, toMs)`.
 *
 * Named `fromMs`/`toMs` and NOT `sinceMs`, matching `standup-queries.ts` and
 * `changelog-queries.ts`: repo-wide, `sinceMs` on an agent INPUT is a lookback DURATION, and
 * handing that duration to SQL compares against January 1970 and matches the whole index. The
 * conversion happens exactly once, in `buildOncallBrief`.
 */
export type Window = {
  readonly fromMs: number;
  readonly toMs: number;
};

type DeploymentRow = {
  id: string;
  service_id: string;
  provider: string;
  environment: string;
  sha: string;
  ref: string;
  started_at_ms: number;
  finished_at_ms: number | null;
  conclusion: string;
  workflow_url: string | null;
  ci_run_external_id: string | null;
  external_id: string | null;
  title: string | null;
  url: string | null;
};

const DEPLOYMENT_COLUMNS = `d.id, d.nimbus_service_id AS service_id, d.provider, d.environment, d.sha, d.ref,
              d.started_at_ms, d.finished_at_ms, d.conclusion, d.workflow_url, d.ci_run_external_id,
              i.external_id AS external_id, i.title AS title, i.url AS url`;

function deploymentOf(row: DeploymentRow): OncallDeployment {
  return {
    id: row.id,
    // `deployment_items` has a FK to `item`, but the join is LEFT and this falls back: an
    // annotated deploy posted to `POST /v1/deployments` whose item row was later pruned would
    // otherwise render a blank heading rather than the deploy it still has every other field for.
    title: row.title ?? row.id,
    url: row.url,
    provider: row.provider,
    environment: row.environment,
    sha: row.sha,
    ref: row.ref,
    startedAtMs: row.started_at_ms,
    finishedAtMs: row.finished_at_ms,
    conclusion: row.conclusion,
    workflowUrl: row.workflow_url,
    ciRunExternalId: row.ci_run_external_id,
  };
}

const SUCCEEDED = " AND d.conclusion = 'success'";

const marksFor = (values: readonly string[]): string => values.map(() => "?").join(",");

/**
 * The deployment that most recently STARTED before `beforeMs`, on this service and environments.
 *
 * **Strictly before**, not `<=`. A deploy whose recorded start equals the incident's open instant
 * to the millisecond did not precede it in any useful sense, and including it would let a brief
 * assert a deploy "before the alert" that a reader comparing the two printed timestamps can see
 * is simultaneous.
 *
 * Ordered on `started_at_ms DESC` with an `id` tiebreak, which the
 * `idx_deployment_items_service_env_started` index already serves for the first key.
 */
export function selectLastDeploymentBefore(
  db: Database,
  nimbusServiceId: string,
  environments: readonly string[],
  beforeMs: number,
  { onlySuccessful = false }: { readonly onlySuccessful?: boolean } = {},
): OncallDeployment | null {
  if (environments.length === 0) return null;
  const row = db
    .query(
      `SELECT ${DEPLOYMENT_COLUMNS}
         FROM deployment_items d
         LEFT JOIN item i ON i.id = d.id
        WHERE d.nimbus_service_id = ?
          AND d.environment IN (${marksFor(environments)})
          AND d.started_at_ms < ?${onlySuccessful ? SUCCEEDED : ""}
        ORDER BY d.started_at_ms DESC, d.id ASC
        LIMIT 1`,
    )
    .get(nimbusServiceId, ...environments, beforeMs) as DeploymentRow | null;
  return row === null ? null : deploymentOf(row);
}

export type DeploymentWindow = {
  /** In the window. */
  readonly fromMs: number;
  /** Not in the window. */
  readonly beforeMs: number;
  readonly limit: number;
  /** Leaves out what was reported as failed, cancelled or still running. */
  readonly onlySuccessful?: boolean;
};

export type DeploymentOfService = OncallDeployment & {
  readonly serviceId: string;
  /** Null when its item is gone. */
  readonly externalId: string | null;
};

/** The deployments that started in a window, newest first and then by id; `total` also counts what is not listed. */
export function selectDeploymentsBetween(
  db: Database,
  serviceIds: readonly string[],
  environments: readonly string[],
  { fromMs, beforeMs, limit, onlySuccessful = false }: DeploymentWindow,
): { readonly rows: readonly DeploymentOfService[]; readonly total: number } {
  if (serviceIds.length === 0 || environments.length === 0) return { rows: [], total: 0 };
  const where = `d.nimbus_service_id IN (${marksFor(serviceIds)})
          AND d.environment IN (${marksFor(environments)})
          AND d.started_at_ms >= ? AND d.started_at_ms < ?${onlySuccessful ? SUCCEEDED : ""}`;
  const args = [...serviceIds, ...environments, fromMs, beforeMs];
  const { total } = db
    .query(`SELECT COUNT(*) AS total FROM deployment_items d WHERE ${where}`)
    .get(...args) as { total: number };
  if (total === 0) return { rows: [], total };
  const rows = db
    .query(
      `SELECT ${DEPLOYMENT_COLUMNS}
         FROM deployment_items d
         LEFT JOIN item i ON i.id = d.id
        WHERE ${where}
        ORDER BY d.started_at_ms DESC, d.id ASC
        LIMIT ?`,
    )
    .all(...args, limit) as DeploymentRow[];
  return {
    rows: rows.map((r) => ({
      ...deploymentOf(r),
      serviceId: r.service_id,
      externalId: r.external_id,
    })),
    total,
  };
}

/**
 * Escape a term for an FTS5 `MATCH`.
 *
 * FTS5's query language treats bare input as SYNTAX — `OR`, `NOT`, `*`, `:` and an unbalanced
 * `"` are all operators or errors, so a service id containing any of them would either change
 * the query's meaning or raise, and this term is not a constant: it comes from `[metrics.dora.*]`
 * config. Wrapping in double quotes makes it a PHRASE, and doubling any internal quote is how
 * FTS5 escapes one inside a phrase.
 *
 * A bound parameter is not sufficient on its own here. Binding protects the SQL layer; the FTS5
 * expression parser runs on the bound VALUE afterwards and re-interprets it, which is why the
 * quoting has to be part of the string rather than left to the driver.
 */
function ftsPhrase(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

/**
 * Chat messages naming the service inside the window, newest first.
 *
 * Matches through `item_fts` over the live `item` table — `(title, body)` since V48. Note this is
 * NOT the legacy `items_fts`, which is built over the LEGACY `items` table on a `name` column;
 * a query written against that one returns nothing here forever, which is the same class of
 * mistake the `index health` roadmap row records for `raw_meta`.
 *
 * **A literal name match, never a semantic one.** A message discussing the outage without naming
 * the service is absent, and one mentioning the service for an unrelated reason is present. The
 * brief discloses that rather than presenting this lane as "the conversation about this
 * incident".
 *
 * The empty term returns nothing rather than matching everything — an unbound service name means
 * there is nothing to search FOR, and `MATCH '""'` is an FTS5 syntax error in any case.
 */
export function selectServiceMessages(
  db: Database,
  w: Window,
  serviceTerm: string,
): OncallMessage[] {
  if (serviceTerm.trim() === "") return [];
  const raw = db
    .query(
      `SELECT i.id, i.service, i.title, i.url, i.modified_at, i.metadata
         FROM item_fts
         JOIN item i ON i.rowid = item_fts.rowid
        WHERE item_fts MATCH ?
          AND i.type = 'message'
          AND i.modified_at >= ?
          AND i.modified_at < ?
        ORDER BY i.modified_at DESC, i.id ASC`,
    )
    .all(ftsPhrase(serviceTerm.trim()), w.fromMs, w.toMs) as RawItemRow[];

  return raw.map((r) => ({
    id: r.id,
    service: r.service,
    title: r.title,
    url: r.url,
    atMs: r.modified_at,
  }));
}

/**
 * Earlier incidents on the SAME PagerDuty service, newest first, excluding the current one.
 *
 * **Same SERVICE, not "similar".** The roadmap row said "the last time a similar alert fired",
 * and similarity over incident titles is a judgement this lane deliberately does not make: the
 * index holds no alert-rule id, no fingerprint and no dedup key, so any similarity here would be
 * string overlap dressed up as a causal claim. Same-service recurrence is a fact, and it is the
 * signal an on-call engineer can act on — four of these in a month means something whatever the
 * titles say.
 *
 * **And never HOW any of them was resolved.** An incident's indexed body is `bodyPreview: status`
 * — the status string — so no narrative, postmortem link or remediation note exists to return.
 * `resolvedByEmail` and `resolvedAtMs` answer who and when; the caller discloses the rest.
 */
export function selectPriorIncidents(
  db: Database,
  pagerdutyServiceId: string,
  beforeMs: number,
  excludeItemId: string,
  limit: number,
): OncallPriorIncident[] {
  if (pagerdutyServiceId === "" || limit <= 0) return [];
  const raw = db
    .query(
      `SELECT ${INCIDENT_COLUMNS}
         FROM item i
        WHERE i.service = '${PAGERDUTY_SERVICE}'
          AND i.type = 'incident'
          AND i.id <> ?
          AND json_valid(i.metadata)
          AND json_extract(i.metadata, '$.pagerduty_service_id') = ?`,
    )
    .all(excludeItemId, pagerdutyServiceId) as RawItemRow[];

  const out: OncallPriorIncident[] = [];
  for (const r of raw) {
    const meta = metadataRecord(r.metadata);
    if (meta === null) continue;
    const openedAtMs = finiteNumberField(meta, "opened_at_ms");
    // Windowed in TypeScript rather than SQL for the reason `finiteNumberField` exists: SQLite
    // would compare a STRING `opened_at_ms` by type ordering and admit it for any bound. An
    // incident with NO open time is excluded rather than admitted — it cannot be placed before
    // the current one, and "prior" is the entire claim this lane makes.
    if (openedAtMs === null || openedAtMs >= beforeMs) continue;
    const status = nonEmptyStringField(meta, "status");
    out.push({
      id: r.id,
      title: r.title,
      url: r.url,
      openedAtMs,
      // The resolution time is `resolved_at_ms` (PagerDuty's own `last_status_change_at`, recorded
      // since IC2), never `modified_at`, which any re-sync or note moves. A row that reads resolved but
      // carries no such key is `closed` with a null time: the render says "time not recorded".
      resolvedAtMs: isActiveIncidentStatus(status)
        ? null
        : finiteNumberField(meta, "resolved_at_ms"),
      closed: !isActiveIncidentStatus(status),
      resolvedByEmail: nonEmptyStringField(meta, "resolved_by_email"),
    });
  }
  return out
    .toSorted((a, b) => (b.openedAtMs ?? 0) - (a.openedAtMs ?? 0) || codeUnitCompare(a.id, b.id))
    .slice(0, limit);
}
