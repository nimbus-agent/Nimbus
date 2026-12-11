// Phase 8 S6: the lanes of `nimbus excellence`, as pure reads over the local index. Each lane catches
// its own errors and returns `{ ok: false, reason }`, so the reason survives the coordinator; none
// renders a 0 for something it could not measure. Kept in `agents/_lib/` (static rule D22(d)): only
// `agents/excellence.ts` emits.

import type { Database } from "bun:sqlite";

import { buildFlagsReport, selectFlagRows } from "../../flags/stale-flags.ts";
import { listRecords } from "../../incident/incident-store.ts";
import { computeDoraMetrics, deploymentFrequency } from "../../metrics/dora.ts";
import type { ServiceConfig } from "../../metrics/dora-config.ts";
import { computeStatsSeries } from "../../metrics/stats.ts";
import { buildServiceViews, filterServiceViews } from "../../servicecatalog/service-view.ts";
import { serviceFreshness } from "./briefing-sources.ts";
import type {
  ChangeRow,
  DoraServiceRow,
  ExcellenceService,
  FlagsSummary,
  IncidentRow,
  Lane,
} from "./excellence-types.ts";

export const DAY_MS = 86_400_000;
const INCIDENT_CAP = 200;
const STALE_KEYS_SHOWN = 10;
const UNMEASURABLE: ReadonlySet<string> = new Set([
  "no_repos",
  "incomplete_merge_data",
  "ci_not_evaluable",
]);

/** Runs a lane, turning a throw into its reason (never a fabricated value). */
export function guard<T>(fn: () => T): Lane<T> {
  try {
    return { ok: true, value: fn() };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

export type Scope = {
  readonly services: readonly ExcellenceService[];
  /** The declared services in scope, with their configs (metrics need a `ServiceConfig`). */
  readonly declared: readonly ServiceConfig[];
};

/** The declared config `--service` names: an exact id first, else the one case-insensitive match. */
export function matchDeclaredService(
  configs: readonly ServiceConfig[],
  id: string,
): ServiceConfig | undefined {
  const exact = configs.find((c) => c.serviceId === id);
  if (exact !== undefined) return exact;
  const want = id.toLowerCase();
  const loose = configs.filter((c) => c.serviceId.toLowerCase() === want);
  return loose.length === 1 ? loose[0] : undefined;
}

/**
 * The services in scope: one `--service`, a `--team`'s (by owner), or every service. "Declared" is
 * the LIVE config the handler validated against, never the projected view (refreshed only at boot and
 * after a sync): a just-declared service is in scope with no owners yet, and a service removed from
 * `nimbus.toml` whose only source was the toml is gone.
 */
export function resolveScope(
  db: Database,
  configs: readonly ServiceConfig[],
  q: { readonly service: string | null; readonly team: string | null },
): Scope {
  const declaredIds = new Set(configs.map((c) => c.serviceId));
  const views = buildServiceViews(db).filter(
    (v) => declaredIds.has(v.id) || v.sources.some((src) => src !== "nimbus.toml"),
  );
  let inViews = views;
  let declared: readonly ServiceConfig[] = configs;
  if (q.service !== null) {
    const c = matchDeclaredService(configs, q.service);
    declared = c === undefined ? [] : [c];
    inViews = views.filter((v) => v.id === c?.serviceId);
  } else if (q.team !== null) {
    inViews = filterServiceViews(views, { ownedBy: q.team });
    const ids = new Set(inViews.map((v) => v.id));
    declared = configs.filter((c) => ids.has(c.serviceId));
  }
  const seen = new Set(inViews.map((v) => v.id));
  const services: ExcellenceService[] = [
    ...inViews.map((v) => ({ id: v.id, declared: declaredIds.has(v.id), owners: v.owners })),
    ...declared
      .filter((c) => !seen.has(c.serviceId))
      .map((c) => ({ id: c.serviceId, declared: true, owners: [] })),
  ];
  return { services, declared };
}

/** Code-unit order (the default `.sort()` order), stated explicitly. */
function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/** A lane's count: the sample when there is one, else null when unmeasurable, else 0. */
function countOrNull(sample: number, gap: string | null): number | null {
  if (sample > 0) return sample;
  return gap !== null && UNMEASURABLE.has(gap) ? null : 0;
}

function changeRow(db: Database, cfg: ServiceConfig, now: number, windowMs: number): ChangeRow {
  const prPoint = computeStatsSeries(db, cfg, "pr-merges", now, windowMs, windowMs).points[0];
  const deploy = deploymentFrequency(db, cfg, now, windowMs);
  const prSample = prPoint?.sample ?? 0;
  const prGap = prPoint?.gap ?? null;
  if (prSample > 0 || deploy.sample > 0) {
    return {
      id: cfg.serviceId,
      kind: "active",
      prs: countOrNull(prSample, prGap),
      prGap,
      deploys: countOrNull(deploy.sample, deploy.gap),
      deployGap: deploy.gap,
      total: prSample + deploy.sample,
    };
  }
  const gaps = [prGap, deploy.gap].flatMap((g) =>
    g !== null && UNMEASURABLE.has(g) ? [String(g)] : [],
  );
  return gaps.length > 0
    ? { id: cfg.serviceId, kind: "not_measurable", gaps: [...new Set(gaps)] }
    : { id: cfg.serviceId, kind: "quiet" };
}

/** Recent change per declared service; the top 3 active ones by merged PRs + deploys (counts). */
export function changeLane(
  db: Database,
  declared: readonly ServiceConfig[],
  now: number,
  windowMs: number,
): { rows: ChangeRow[]; top: string[] } {
  const rows = declared.map((c) => changeRow(db, c, now, windowMs));
  const top = rows
    .flatMap((r) => (r.kind === "active" ? [r] : []))
    .sort((a, b) => b.total - a.total || compareCodeUnits(a.id, b.id))
    .slice(0, 3)
    .map((r) => r.id);
  return { rows, top };
}

const DORA_NAMES = [
  ["deployment_frequency", "deployment frequency"],
  ["lead_time_for_changes", "lead time"],
  ["change_failure_rate", "change failure rate"],
  ["mttr", "time to restore"],
] as const;

export function doraLane(
  db: Database,
  cfgs: readonly ServiceConfig[],
  now: number,
  windowMs: number,
): DoraServiceRow[] {
  return cfgs.map((cfg) => {
    const r = computeDoraMetrics(db, cfg, now, windowMs);
    return {
      id: cfg.serviceId,
      metrics: DORA_NAMES.map(([key, name]) => {
        const m = r.metrics[key];
        return { name, value: m.value, unit: m.unit, gap: m.gap };
      }),
    };
  });
}

export function flagsLane(
  db: Database,
  declared: readonly ServiceConfig[],
  now: number,
  staleAfterDays: number,
): FlagsSummary {
  const bindings = declared.flatMap((c) => c.featureFlags);
  if (bindings.length === 0) return { kind: "unbound" };
  const rows = selectFlagRows(db, { bindings });
  const providers = [...new Set(bindings.map((b) => b.service))].sort(compareCodeUnits);
  const withRows = new Set(rows.map((r) => r.service));
  const empty = providers.filter((p) => !withRows.has(p));
  const unsynced = empty.filter((p) => !isSynced(db, p));
  const zeroRows = empty.filter((p) => !unsynced.includes(p));
  if (rows.length === 0 && unsynced.length === providers.length) {
    throw new Error(`${unsynced.join(", ")} not synced`);
  }
  // A provider with rows can still hold a binding that matches none of them: name each such binding.
  const emptyBindings = declared.flatMap((c) =>
    c.featureFlags
      .filter((b) => withRows.has(b.service) && selectFlagRows(db, { bindings: [b] }).length === 0)
      .map((b) => {
        const flag = b.flag === null ? "" : `:${b.flag}`;
        return `${c.serviceId}: ${b.service}:${b.project}${flag} matches no indexed flag`;
      }),
  );
  const report = buildFlagsReport(rows, now, staleAfterDays);
  return {
    kind: "counts",
    stale: report.stale.length,
    fresh: report.fresh,
    notJudged: report.unverifiable + Object.values(report.cannotJudge).reduce((a, b) => a + b, 0),
    archived: report.archived,
    notApplicable: report.notApplicable,
    staleKeys: report.stale.slice(0, STALE_KEYS_SHOWN).map((s) => `${s.service}:${s.externalId}`),
    unsynced,
    zeroRows,
    emptyBindings,
    unboundServices: declared.filter((c) => c.featureFlags.length === 0).map((c) => c.serviceId),
  };
}

function isSynced(db: Database, connector: string): boolean {
  const f = serviceFreshness(db, [connector])[0];
  return f?.connected === true && f.lastSyncMs !== null;
}

/** Connected (configured) but never synced: its records are missing, so it is named. */
function isConnectedUnsynced(db: Database, connector: string): boolean {
  const f = serviceFreshness(db, [connector])[0];
  return f?.connected === true && f.lastSyncMs === null;
}

/** Records of one service and source whose status the incident engine could not determine. */
function unknownStatusCount(db: Database, service: string, source: string): number {
  const row = db
    .query<{ n: number }, [string, string]>(
      "SELECT COUNT(*) AS n FROM incident_record WHERE service = ? AND trigger_service = ? AND status = 'unknown'",
    )
    .get(service, source);
  return row?.n ?? 0;
}

/** The incident sources a service binds, each with the connector(s) that feed it. */
function incidentSources(c: ServiceConfig): { label: string; connectors: string[] }[] {
  const out: { label: string; connectors: string[] }[] = [];
  if (c.pagerdutyServices.length > 0) out.push({ label: "pagerduty", connectors: ["pagerduty"] });
  if (c.jsmAlertTags.length > 0) out.push({ label: "jira", connectors: ["jira"] });
  if (c.sentryProjects.length > 0) out.push({ label: "sentry", connectors: ["sentry"] });
  if (c.dataModels.length > 0) {
    out.push({ label: "montecarlo/bigeye", connectors: ["montecarlo", "bigeye"] });
  }
  return out;
}

/**
 * Per declared service: its bindings and their sync state first (so a never-synced source is named, not hidden
 * behind an empty table), then the open records of its SYNCED sources only (a record kept from a source that is no
 * longer synced is not counted; that source is named instead).
 */
export function incidentsLane(db: Database, declared: readonly ServiceConfig[]): IncidentRow[] {
  const anyRecord = db.query("SELECT 1 AS one FROM incident_record LIMIT 1").get() !== null;
  return declared.map((c) => {
    const sources = incidentSources(c);
    if (sources.length === 0) return { id: c.serviceId, kind: "no_bindings" };
    const syncedIds = sources.flatMap((src) => src.connectors.filter((id) => isSynced(db, id)));
    const wholeUnsynced = sources.filter(
      (src) => !src.connectors.some((id) => syncedIds.includes(id)),
    );
    if (wholeUnsynced.length === sources.length) {
      return { id: c.serviceId, kind: "unsynced", sources: wholeUnsynced.map((src) => src.label) };
    }
    // A source fed by two connectors (Monte Carlo / Bigeye) counts as read when either has synced; the other one,
    // connected but never synced, is named so the count does not look complete.
    const partly = sources
      .filter(
        (src) => src.connectors.length > 1 && src.connectors.some((id) => syncedIds.includes(id)),
      )
      .flatMap((src) => src.connectors.filter((id) => isConnectedUnsynced(db, id)));
    const unsynced = [...wholeUnsynced.map((src) => src.label), ...partly];
    if (unsynced.length === sources.length && partly.length === 0) {
      return { id: c.serviceId, kind: "unsynced", sources: unsynced };
    }
    if (!anyRecord) return { id: c.serviceId, kind: "no_data", unsynced };
    let open = 0;
    let unknown = 0;
    for (const source of syncedIds) {
      open += listRecords(db, {
        open: true,
        service: c.serviceId,
        source,
        limit: INCIDENT_CAP + 1,
      }).length;
      unknown += unknownStatusCount(db, c.serviceId, source);
    }
    return {
      id: c.serviceId,
      kind: "count",
      open: Math.min(open, INCIDENT_CAP),
      capped: open > INCIDENT_CAP,
      unknown,
      unsynced,
    };
  });
}
