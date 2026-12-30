/** The system-state factor: open incidents and alerts, a recent failed deploy, and index freshness. */

import type { Database } from "bun:sqlite";
import {
  readPagerdutySyncFreshness,
  selectLastDeploymentBefore,
} from "../../agents/_lib/oncall-queries.ts";
import { OUTAGE_RECORDS } from "../../incident/outage-records.ts";
import { servicesOfClass } from "../../incident/trigger-sources.ts";
import type { ServiceConfig } from "../../metrics/dora-config.ts";
import { buildServiceIdentityResolver } from "../../metrics/service-identity.ts";
import {
  DAY_MS,
  known,
  LEVEL_RANK,
  plural,
  RISK_SCORING,
  type RiskFactor,
  type RiskInputs,
  type ScoringRow,
  unknown,
} from "./scoring.ts";

/** The PagerDuty index older than this is not evidence about open incidents. */
export const RISK_INDEX_FRESH_MS = 6 * 3_600_000;

// ---------------------------------------------------------------------------
// system_state
// ---------------------------------------------------------------------------

type OpenRow = { id: string; metadata: string };

function parseMeta(raw: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(raw) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

// lane-census: scope=incident service=pagerduty
function openIncidentRows(db: Database): OpenRow[] {
  return db
    .query(
      `SELECT id, metadata FROM item
       WHERE service = 'pagerduty' AND type = 'incident'
         AND json_extract(metadata, '$.status') IN ('triggered', 'acknowledged')
       LIMIT 2000`,
    )
    .all() as OpenRow[];
}

// lane-census: scope=alert service=jira
function openAlertRows(db: Database): OpenRow[] {
  return db
    .query(
      `SELECT id, metadata FROM item
       WHERE service = 'jira' AND type = 'alert'
         AND json_extract(metadata, '$.status') = 'open'
       LIMIT 2000`,
    )
    .all() as OpenRow[];
}

function syncAgeMs(db: Database, connectorId: string, nowMs: number): number | null {
  const row = db
    .query("SELECT last_sync_at FROM sync_state WHERE connector_id = ? LIMIT 1")
    .get(connectorId) as { last_sync_at: number | null } | null;
  const last = row?.last_sync_at;
  return typeof last === "number" && Number.isFinite(last) ? Math.max(0, nowMs - last) : null;
}

type Hit = { readonly row: ScoringRow; readonly text: string };

function incidentHits(
  db: Database,
  cfg: ServiceConfig,
  targets: ReadonlySet<string>,
  resolve: ReturnType<typeof buildServiceIdentityResolver>,
): Hit[] {
  const p1 = new Set(["p1", ...cfg.severityP1Aliases.map((a) => a.toLowerCase())]);
  const hits: Hit[] = [];
  for (const r of openIncidentRows(db)) {
    const meta = parseMeta(r.metadata);
    if (meta === null) continue;
    const res = resolve({ service: "pagerduty", type: "incident", metadata: meta });
    if (res.kind !== "bound" || !targets.has(res.serviceId)) continue;
    const own = res.serviceId === cfg.serviceId;
    // lane-census: scope=incident service=pagerduty
    const sev = typeof meta["severity"] === "string" ? meta["severity"].toLowerCase() : "";
    // lane-census: scope=incident service=pagerduty
    const status = String(meta["status"]);
    if (own && p1.has(sev)) {
      hits.push({
        row: "open_p1_incident_own",
        text: `open P1 incident ${r.id} (${status}) on ${cfg.serviceId}`,
      });
    } else {
      hits.push({
        row: own ? "open_incident_own" : "open_incident_dependency",
        text: `open incident ${r.id} (${status}) on ${res.serviceId}`,
      });
    }
  }
  return hits;
}

function alertHits(
  db: Database,
  targets: ReadonlySet<string>,
  resolve: ReturnType<typeof buildServiceIdentityResolver>,
): { hits: Hit[]; unscored: number } {
  const hits: Hit[] = [];
  let unscored = 0;
  for (const r of openAlertRows(db)) {
    const meta = parseMeta(r.metadata);
    if (meta === null) continue;
    const res = resolve({ service: "jira", type: "alert", metadata: meta });
    if (res.kind !== "bound" || !targets.has(res.serviceId)) continue;
    // lane-census: scope=alert service=jira
    const priority = meta["priority"];
    if (priority === "P1" || priority === "P2") {
      hits.push({
        row: "open_alert_p1_p2",
        text: `open ${priority} alert ${r.id} on ${res.serviceId}`,
      });
    } else {
      unscored += 1;
    }
  }
  return { hits, unscored };
}

const RECORD_ONLY_SOURCES = [...servicesOfClass("signal"), ...servicesOfClass("monitoring")];

// The open incident records of the sources the item reads above do not cover (Phase 10 IC8). Only the record's
// stored service and status are read; a record whose service is unbound never counts.
function openRecordHits(db: Database, targets: ReadonlySet<string>): Hit[] {
  const rows = db
    .query(
      `SELECT id, trigger_service, service FROM ${OUTAGE_RECORDS}
        WHERE status = 'open' AND trigger_service IN (SELECT value FROM json_each(?)) AND service IS NOT NULL
        ORDER BY opened_at_ms DESC, id`,
    )
    .all(JSON.stringify(RECORD_ONLY_SOURCES)) as {
    id: string;
    trigger_service: string;
    service: string;
  }[];
  return rows
    .filter((r) => targets.has(r.service))
    .map((r) => ({
      row: "open_record_other_source" as const,
      text: `open ${r.trigger_service} incident record ${r.id} on ${r.service}`,
    }));
}

function recentFailedDeploy(inputs: RiskInputs): Hit | null {
  const { db, cfg, nowMs } = inputs;
  const last = selectLastDeploymentBefore(db, cfg.serviceId, cfg.deployEnvironments, nowMs + 1);
  if (last?.conclusion !== "failure") return null;
  const at = last.finishedAtMs ?? last.startedAtMs;
  if (nowMs - at > DAY_MS) return null;
  return {
    row: "recent_failed_deploy",
    text: `the latest ${last.environment} deployment (${last.sha.slice(0, 7)}) failed ${String(Math.max(0, Math.round((nowMs - at) / 3_600_000)))}h ago`,
  };
}

/** The factor row with the highest level among `hits` (the first on a tie, so the order of evidence is stable). */
function worst(hits: readonly Hit[]): ScoringRow {
  let best = hits[0] as Hit;
  for (const h of hits) {
    if (LEVEL_RANK[RISK_SCORING[h.row].level] > LEVEL_RANK[RISK_SCORING[best.row].level]) best = h;
  }
  return best.row;
}

export function systemStateFactor(inputs: RiskInputs): RiskFactor {
  const { db, cfg, configs, nowMs } = inputs;
  const all = new Map(configs);
  all.set(cfg.serviceId, cfg);
  const deps = cfg.dependsOn.filter((d) => d !== cfg.serviceId && all.has(d));
  const unconfiguredDeps = cfg.dependsOn.filter((d) => !all.has(d));
  const targets = new Set([cfg.serviceId, ...deps]);
  const targetCfgs = [...targets].map((id) => all.get(id) as ServiceConfig);

  const pdBound = targetCfgs.some((c) => c.pagerdutyServices.length > 0);
  const pdFresh = readPagerdutySyncFreshness(db, nowMs).ageMs;
  const incidentsReady = pdBound && pdFresh !== null && pdFresh <= RISK_INDEX_FRESH_MS;
  const alertsBound = targetCfgs.some((c) => c.jsmAlertTags.length > 0);
  const jiraAge = syncAgeMs(db, "jira", nowMs);
  const alertsReady = alertsBound && jiraAge !== null && jiraAge <= RISK_INDEX_FRESH_MS;

  const resolve = buildServiceIdentityResolver(all);
  const hits: Hit[] = [];
  let unscoredAlerts = 0;
  if (incidentsReady) hits.push(...incidentHits(db, cfg, targets, resolve));
  if (alertsReady) {
    const a = alertHits(db, targets, resolve);
    hits.push(...a.hits);
    unscoredAlerts = a.unscored;
  }
  hits.push(...openRecordHits(db, targets));
  const failed = recentFailedDeploy(inputs);
  if (failed !== null) hits.push(failed);

  if (hits.length > 0) {
    return known("system_state", worst(hits), hits.map((h) => h.text).join("; "));
  }
  if (!incidentsReady && !alertsReady) {
    return unknown(
      "system_state",
      "no incident or alert source is both bound to this service (or a dependency) and freshly synced, so open incidents cannot be ruled out" +
        "; no failed deployment in the last 24h",
    );
  }
  const checked = [
    incidentsReady ? "incidents" : null,
    alertsReady ? "alerts" : null,
    "the last deployment",
  ].filter((x): x is string => x !== null);
  const depsNote = deps.length > 0 ? `; dependencies: ${deps.join(", ")}` : "";
  const notes = [
    `none open or failed (checked ${checked.join(", ")}${depsNote})`,
    unscoredAlerts > 0
      ? `${plural(unscoredAlerts, "lower-priority alert")} open, not scored`
      : null,
    !incidentsReady
      ? "incident source not bound or not fresh, so incidents were not checked"
      : null,
    !alertsReady ? "alert source not bound or not fresh, so alerts were not checked" : null,
    unconfiguredDeps.length > 0
      ? `depends_on ${unconfiguredDeps.join(", ")} has no configuration and was not checked`
      : null,
  ].filter((x): x is string => x !== null);
  return known("system_state", "system_clear", notes.join("; "));
}
