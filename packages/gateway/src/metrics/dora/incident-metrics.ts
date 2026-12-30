/** The two incident-based metrics: change failure rate and time to restore. */

import type { Database } from "bun:sqlite";
import type { ServiceConfig } from "../dora-config.ts";
import { selectDeployments } from "./deploys.ts";
import type { Deploy, DoraGap, DoraMetricValue } from "./types.ts";
import {
  gapOrNull,
  hasAnnotation,
  LOW_SAMPLE_THRESHOLD,
  medianOfSorted,
  noCiDeploysGap,
  sourceGap,
  withAzureNote,
} from "./values.ts";

type IncidentRow = {
  id: string;
  modified_at: number;
  metadata: string | null;
  synced_at: number;
};

type ResolvedIncident = {
  opened: number;
  resolved: number;
  pdService: string;
};

/** The resolved incidents with a resolution time, and how many resolved rows had to be left out. */
type ResolvedSample = { incidents: ResolvedIncident[]; withoutResolutionTime: number };

/**
 * MTTR's sample: PagerDuty incidents that are RESOLVED and carry `resolved_at_ms` (the provider's own
 * `last_status_change_at`, recorded since IC2), windowed on THAT time. `modified_at` is the last touch,
 * which a note or a re-assignment moves after the fact, so it is not a resolution time and is never read
 * as one. A resolved row WITHOUT the key (written before IC2 and not yet re-synced) has no resolution
 * time: it is dropped from the sample and counted, so the caller can say so
 * (`incomplete_resolution_data`). Its window membership is judged by `modified_at`, the only clock it
 * has, so the count is of rows that plausibly belong to the window.
 */
// lane-census: scope=incident service=pagerduty
function selectResolvedIncidents(
  db: Database,
  cfg: ServiceConfig,
  nowMs: number,
  sinceMs: number,
): ResolvedSample {
  if (cfg.pagerdutyServices.length === 0) return { incidents: [], withoutResolutionTime: 0 };
  const placeholders = cfg.pagerdutyServices.map(() => "?").join(",");
  const lo = nowMs - sinceMs;
  const rows = db
    .query(
      `SELECT i.id, i.modified_at, i.metadata, i.synced_at
       FROM item i
       WHERE i.service = 'pagerduty'
         AND i.type = 'incident'
         AND json_valid(i.metadata)
         AND json_extract(i.metadata, '$.status') = 'resolved'
         AND json_extract(i.metadata, '$.pagerduty_service_id') IN (${placeholders})
         AND (
           (json_type(i.metadata, '$.resolved_at_ms') IN ('integer', 'real')
             AND json_extract(i.metadata, '$.resolved_at_ms') >= ?
             AND json_extract(i.metadata, '$.resolved_at_ms') <= ?)
           OR (COALESCE(json_type(i.metadata, '$.resolved_at_ms'), '') NOT IN ('integer', 'real')
             AND i.modified_at >= ?
             AND i.modified_at <= ?)
         )`,
    )
    .all(...cfg.pagerdutyServices, lo, nowMs, lo, nowMs) as IncidentRow[];
  const incidents: ResolvedIncident[] = [];
  let withoutResolutionTime = 0;
  for (const r of rows) {
    const meta = JSON.parse(r.metadata ?? "{}") as Record<string, unknown>;
    const resolvedRaw = meta["resolved_at_ms"];
    if (typeof resolvedRaw !== "number") {
      withoutResolutionTime += 1;
      continue;
    }
    const openedRaw = meta["opened_at_ms"];
    const opened = typeof openedRaw === "number" ? openedRaw : r.synced_at;
    const pdRaw = meta["pagerduty_service_id"];
    const pdService = typeof pdRaw === "string" ? pdRaw : "";
    incidents.push({ opened, resolved: resolvedRaw, pdService });
  }
  return { incidents, withoutResolutionTime };
}

type AttributionIncident = {
  opened: number;
};

/**
 * Incidents that could be ATTRIBUTED to a deploy inside `[startMs, endMs]`.
 *
 * Deliberately NOT `selectResolvedIncidents`, which is correct for `mttr` and wrong here, for
 * one reason: **the column it windows on is not the column attribution reads.** It bounds on
 * `i.modified_at` — for a resolved incident, effectively RESOLUTION time — while the
 * attribution loop compares `opened_at_ms`. An incident opened inside the window moments after
 * a deploy, but resolved after the window's upper edge, was therefore never a candidate and its
 * deploy was reported CLEAN. That is not a corner case: `mttr` exists precisely because
 * resolution lag runs to hours and days, so it is the normal shape near any upper edge.
 *
 * It matters far more for a SERIES than for the single scalar this originally served. A
 * `GET /v1/metrics/dora` window has exactly one upper edge, `now`, where the incident genuinely
 * has not happened yet and no contract can do better. A series has N upper edges and every one
 * of them is in the past, with the incident sitting in the index, readable, and ignored.
 *
 * Two bounds, both deliberate:
 *  - The upper bound extends past `endMs` by `incidentWindowMs` and no further, because a deploy
 *    just inside the edge can still be blamed for an incident opening just outside it. The
 *    DEPLOY selection is NOT widened to match — `deploys.length` is the denominator, so widening
 *    it would change the number the metric reports rather than correct it.
 *  - There is no `synced_at` fallback. `selectResolvedIncidents` has one, and it is indefensible
 *    for attribution specifically: `synced_at` is our INDEXING time, so falling back to it blames
 *    whichever deploy happened to precede the moment we happened to index the row. An incident
 *    with no real opened timestamp is excluded from attribution instead, matching the rule
 *    `stats.ts`'s `incidentsOpened` already states for the same reason.
 *
 * `json_valid` guards every `json_extract`, which RAISES on malformed JSON in this position.
 *
 * There is deliberately NO `status = 'resolved'` predicate, which is the second half of the same
 * defect and was closed a step later. `selectResolvedIncidents` requires it because MTTR needs a
 * resolution timestamp to compute a duration; attribution reads only `opened`, so inheriting that
 * filter answered a question this function is not asking. While it stood, a deploy that caused an
 * outage was reported CLEAN for as long as the outage was still burning, and became a change
 * failure only once somebody closed the ticket. Worse, it made the metric depend on something
 * nobody chose: a resolved incident whose row has not been re-synced still reads `triggered` here,
 * so the answer moved with how fresh the PagerDuty sync happened to be. `stats.ts`'s
 * `incidentsOpened` — which asks the same shape of question, what opened in this window — has no
 * status predicate either, and is the precedent.
 */
function selectAttributionIncidents(
  db: Database,
  cfg: ServiceConfig,
  startMs: number,
  endMs: number,
  incidentWindowMs: number,
): AttributionIncident[] {
  if (cfg.pagerdutyServices.length === 0) return [];
  const placeholders = cfg.pagerdutyServices.map(() => "?").join(",");
  const rows = db
    .query(
      `SELECT json_extract(i.metadata, '$.opened_at_ms') AS opened
       FROM item i
       WHERE i.service = 'pagerduty'
         AND i.type = 'incident'
         AND json_valid(i.metadata)
         AND json_extract(i.metadata, '$.pagerduty_service_id') IN (${placeholders})
         AND json_extract(i.metadata, '$.opened_at_ms') >= ?
         AND json_extract(i.metadata, '$.opened_at_ms') <= ?`,
    )
    .all(...cfg.pagerdutyServices, startMs, endMs + incidentWindowMs) as { opened: unknown }[];
  const out: AttributionIncident[] = [];
  for (const r of rows) {
    // Re-checked in TypeScript rather than trusted from SQL: `opened_at_ms` is connector-written
    // metadata, and a string there would compare by SQLite's type ordering rather than numerically.
    if (typeof r.opened === "number") out.push({ opened: r.opened });
  }
  return out;
}

function measuredFailureRate(
  db: Database,
  cfg: ServiceConfig,
  nowMs: number,
  sinceMs: number,
): DoraMetricValue {
  if (cfg.repos.length === 0) {
    return { value: null, unit: "ratio", sample: 0, gap: "no_repos" };
  }
  const deploys = selectDeployments(db, cfg, nowMs, sinceMs);
  if (deploys.length === 0) {
    return { value: null, unit: "ratio", sample: 0, gap: noCiDeploysGap(cfg) };
  }
  const mapped = cfg.pagerdutyServices.length > 0;
  // Only an annotation can say that a deploy failed. With neither, there is no failure to look at.
  if (!mapped && !hasAnnotation(deploys)) {
    return { value: null, unit: "ratio", sample: deploys.length, gap: "no_pagerduty_mapping" };
  }
  const windowMs = cfg.incidentWindowMinutes * 60_000;
  // A rollout that finished inside the window can have started, and broken something, before it.
  const from = deploys.reduce((min, d) => Math.min(min, d.startedAt), nowMs - sinceMs);
  const incidents = selectAttributionIncidents(db, cfg, from, nowMs, windowMs);
  const failed = failedDeploys(deploys, incidents, windowMs);
  return gapOrNull({
    value: failed.size / deploys.length,
    unit: "ratio",
    sample: deploys.length,
    // Without the mapping, a failure only an incident would show is missing.
    gap: mapped ? sourceGap(deploys) : "no_pagerduty_mapping",
  });
}

export function changeFailureRate(
  db: Database,
  cfg: ServiceConfig,
  nowMs: number,
  sinceMs: number,
): DoraMetricValue {
  const measured = measuredFailureRate(db, cfg, nowMs, sinceMs);
  return withAzureNote(db, cfg, { pullRequests: false, builds: true }, measured);
}

/**
 * The deploys reported as failed, and for each incident the one that last started before it, if it opened during
 * that rollout or at most the window after it finished.
 */
function failedDeploys(
  deploys: readonly Deploy[],
  incidents: readonly AttributionIncident[],
  windowMs: number,
): ReadonlySet<string> {
  const sortedDeploys = deploys
    .map((d) => ({ id: d.id, t: d.startedAt, until: Math.max(d.at, d.startedAt) + windowMs }))
    .sort((a, b) => a.t - b.t);
  const failedDeployIds = new Set(deploys.filter((d) => d.outcome === "failure").map((d) => d.id));
  for (const inc of incidents) {
    let attributed: string | undefined;
    for (const d of sortedDeploys) {
      if (d.t > inc.opened) break;
      if (inc.opened <= d.until) attributed = d.id;
    }
    if (attributed !== undefined) failedDeployIds.add(attributed);
  }
  return failedDeployIds;
}

export function mttr(
  db: Database,
  cfg: ServiceConfig,
  nowMs: number,
  sinceMs: number,
): DoraMetricValue {
  if (cfg.pagerdutyServices.length === 0) {
    return { value: null, unit: "seconds_median", sample: 0, gap: "no_pagerduty_mapping" };
  }
  const { incidents, withoutResolutionTime } = selectResolvedIncidents(db, cfg, nowMs, sinceMs);
  // A resolved incident with no recorded resolution time was dropped from the sample: say so rather than
  // reporting a median over fewer incidents as if it were complete.
  const droppedGap: DoraGap = withoutResolutionTime > 0 ? "incomplete_resolution_data" : null;
  if (incidents.length === 0) {
    return { value: null, unit: "seconds_median", sample: 0, gap: droppedGap ?? "low_sample" };
  }
  const durations = incidents.map((i) => Math.max(0, Math.floor((i.resolved - i.opened) / 1000)));
  durations.sort((a, b) => a - b);
  const median = medianOfSorted(durations);
  const lowSampleGap: DoraGap = durations.length < LOW_SAMPLE_THRESHOLD ? "low_sample" : null;
  return {
    value: median,
    unit: "seconds_median",
    sample: durations.length,
    gap: droppedGap ?? lowSampleGap,
  };
}
