/** The open incidents of the page's services, and whether each source behind them can be trusted. */

import type { Database } from "bun:sqlite";
import { metadataRecord } from "../../agents/_lib/item-metadata.ts";
import {
  readPagerdutySyncFreshness,
  selectAllActiveIncidents,
} from "../../agents/_lib/oncall-queries.ts";
import { buildServiceIdentityResolver } from "../../metrics/service-identity.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import { textFieldOrNull } from "../../util/json-values.ts";
import { norm, publicName, safeHttpUrl, scrubPublicText, shortRef } from "./public-text.ts";
import type {
  AlertRow,
  OpenAlert,
  ServiceFilter,
  SourceId,
  StatuspageIncident,
  StatuspageIncidentsStatus,
  StatuspageModel,
  StatuspageOptions,
  StatuspageSource,
} from "./types.ts";

export const STATUSPAGE_MAX_INCIDENTS = 100;
export const STATUSPAGE_TITLE_MAX = 200;
/** A source whose last sync is older than this is called out as possibly out of date. */
export const STATUSPAGE_STALE_MS = 6 * 3_600_000;

const PAGERDUTY_SERVICE = "pagerduty";
const JIRA_SERVICE = "jira";

function countItems(db: Database, service: string, type: string): number {
  const row = db
    .query("SELECT COUNT(*) AS n FROM item WHERE service = ? AND type = ?")
    .get(service, type) as { n: number } | null;
  return row?.n ?? 0;
}

function lastSyncOf(db: Database, connectorId: string): number | null {
  const row = db
    .query("SELECT last_sync_at FROM sync_state WHERE connector_id = ? LIMIT 1")
    .get(connectorId) as { last_sync_at: number | null } | null;
  const v = row?.last_sync_at;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function readOpenAlerts(db: Database): { open: OpenAlert[]; total: number } {
  const rows = db
    .query("SELECT id, title, metadata FROM item WHERE service = ? AND type = 'alert'")
    .all(JIRA_SERVICE) as AlertRow[];
  const open: OpenAlert[] = [];
  for (const row of rows) {
    const meta = metadataRecord(row.metadata);
    if (meta === null) continue;
    // A closed alert is `status: "closed"`; a missing status counts as open (hiding a live alert is
    // the worse error, as for PagerDuty incidents).
    if (norm(textFieldOrNull(meta, "status") ?? "") !== "closed") open.push({ row, meta });
  }
  return { open, total: rows.length };
}

function alertTags(meta: Record<string, unknown>): string[] {
  // lane-census: scope=alert service=jira
  const t = meta["tags"];
  return Array.isArray(t) ? t.filter((x): x is string => typeof x === "string").map(norm) : [];
}

function byOpened(a: StatuspageIncident, b: StatuspageIncident): number {
  if (a.openedAtMs === null && b.openedAtMs === null) return codeUnitCompare(a.ref, b.ref);
  if (a.openedAtMs === null) return 1;
  if (b.openedAtMs === null) return -1;
  return b.openedAtMs - a.openedAtMs || codeUnitCompare(a.ref, b.ref);
}

function pagerdutyIncidents(
  db: Database,
  opts: StatuspageOptions,
  filter: ServiceFilter | null,
  resolver: ReturnType<typeof buildServiceIdentityResolver>,
): StatuspageIncident[] {
  const out: StatuspageIncident[] = [];
  for (const i of selectAllActiveIncidents(db)) {
    if (
      filter !== null &&
      !(i.pagerdutyServiceId !== null && filter.pd.has(i.pagerdutyServiceId))
    ) {
      continue;
    }
    const res = resolver({
      service: PAGERDUTY_SERVICE,
      type: "incident",
      metadata: i.pagerdutyServiceId === null ? {} : { pagerduty_service_id: i.pagerdutyServiceId },
    });
    const url = opts.links === true ? safeHttpUrl(i.url) : undefined;
    out.push({
      kind: "pagerduty_incident",
      ref: shortRef(i.id),
      status: publicName(i.status),
      severity: publicName(i.severity),
      urgency: publicName(i.urgency),
      service: res.kind === "bound" ? res.serviceId : null,
      openedAtMs: i.openedAtMs,
      ...(opts.titles === true
        ? { title: scrubPublicText(i.title, STATUSPAGE_TITLE_MAX, opts.links === true) }
        : {}),
      ...(url === undefined ? {} : { url }),
    });
  }
  return out;
}

function jsmAlerts(
  alerts: readonly OpenAlert[],
  opts: StatuspageOptions,
  filter: ServiceFilter | null,
  resolver: ReturnType<typeof buildServiceIdentityResolver>,
): StatuspageIncident[] {
  const out: StatuspageIncident[] = [];
  for (const { row, meta } of alerts) {
    if (filter !== null && !alertTags(meta).some((t) => filter.tags.has(t))) continue;
    const res = resolver({ service: JIRA_SERVICE, type: "alert", metadata: meta });
    // lane-census: scope=alert service=jira
    const opened = meta["opened_at_ms"];
    out.push({
      kind: "jsm_alert",
      ref: shortRef(textFieldOrNull(meta, "alert_id") ?? row.id),
      status: publicName(textFieldOrNull(meta, "status")),
      severity: publicName(textFieldOrNull(meta, "priority")),
      urgency: null,
      service: res.kind === "bound" ? res.serviceId : null,
      openedAtMs: typeof opened === "number" && Number.isFinite(opened) ? opened : null,
      ...(opts.titles === true
        ? { title: scrubPublicText(row.title, STATUSPAGE_TITLE_MAX, opts.links === true) }
        : {}),
    });
  }
  return out;
}

function sourceState(
  source: SourceId,
  indexed: boolean,
  lastSyncMs: number | null,
  open: number,
  nowMs: number,
): StatuspageSource {
  const stale = lastSyncMs !== null && nowMs - lastSyncMs > STATUSPAGE_STALE_MS;
  return { source, indexed, lastSyncMs, stale, open };
}

const SOURCE_NAME: Record<SourceId, string> = {
  pagerduty: "PagerDuty",
  jsm: "Jira Service Management",
};

/** The incidents section and its gaps (what is not indexed, what is stale, what is cut). */
export function gatherIncidents(
  db: Database,
  opts: StatuspageOptions,
  filter: ServiceFilter | null,
  gaps: string[],
): StatuspageModel["incidents"] {
  const resolver = buildServiceIdentityResolver(opts.serviceConfigs);
  const alerts = readOpenAlerts(db);
  const pd = pagerdutyIncidents(db, opts, filter, resolver);
  const jsm = jsmAlerts(alerts.open, opts, filter, resolver);
  const items = [...pd, ...jsm].sort(byOpened);

  const pdFresh = readPagerdutySyncFreshness(db, opts.nowMs);
  const pdIndexed = pdFresh.reason === null || countItems(db, PAGERDUTY_SERVICE, "incident") > 0;
  const jsmIndexed = alerts.total > 0;
  const sources = [
    sourceState("pagerduty", pdIndexed, pdFresh.lastSyncMs, pd.length, opts.nowMs),
    sourceState(
      "jsm",
      jsmIndexed,
      jsmIndexed ? lastSyncOf(db, JIRA_SERVICE) : null,
      jsm.length,
      opts.nowMs,
    ),
  ];
  let status: StatuspageIncidentsStatus = "open";
  if (!pdIndexed && !jsmIndexed) status = "no_data";
  else if (items.length === 0) status = "none_open";
  if (!pdIndexed) {
    gaps.push("No PagerDuty incident data is indexed (connect PagerDuty and let a sync run).");
  }
  if (!jsmIndexed) {
    gaps.push("No Jira Service Management alert data is indexed, so open alerts are not shown.");
  }
  for (const s of sources) {
    if (s.stale) {
      gaps.push(
        `${SOURCE_NAME[s.source]} data was last synced more than 6 hours before this page was generated.`,
      );
    }
  }
  if (items.length > STATUSPAGE_MAX_INCIDENTS) {
    gaps.push(
      `Only the newest ${String(STATUSPAGE_MAX_INCIDENTS)} of ${String(items.length)} open incidents are listed.`,
    );
  }
  return {
    status,
    total: items.length,
    items: items.slice(0, STATUSPAGE_MAX_INCIDENTS),
    sources,
  };
}
