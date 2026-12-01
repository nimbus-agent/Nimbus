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

/** The services in scope: one `--service`, a `--team`'s (by owner), or every service. */
export function resolveScope(
  db: Database,
  configs: readonly ServiceConfig[],
  q: { readonly service: string | null; readonly team: string | null },
): Scope {
  const views = buildServiceViews(db);
  let inScope = views;
  if (q.service !== null) {
    const want = q.service.toLowerCase();
    inScope = views.filter((v) => v.id.toLowerCase() === want);
  } else if (q.team !== null) {
    inScope = filterServiceViews(views, { ownedBy: q.team });
  }
  const ids = new Set(inScope.filter((v) => v.declared).map((v) => v.id));
  return {
    services: inScope.map((v) => ({ id: v.id, declared: v.declared, owners: v.owners })),
    declared: configs.filter((c) => ids.has(c.serviceId)),
  };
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
      prs: prSample > 0 ? prSample : prGap !== null && UNMEASURABLE.has(prGap) ? null : 0,
      prGap: prSample > 0 ? null : prGap,
      deploys:
        deploy.sample > 0
          ? deploy.sample
          : deploy.gap !== null && UNMEASURABLE.has(deploy.gap)
            ? null
            : 0,
      deployGap: deploy.sample > 0 ? null : deploy.gap,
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
    .sort((a, b) => b.total - a.total || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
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
  const providers = [...new Set(bindings.map((b) => b.service))].sort();
  const withRows = new Set(rows.map((r) => r.service));
  const unsynced = providers.filter((p) => {
    if (withRows.has(p)) return false;
    const f = serviceFreshness(db, [p])[0];
    return f === undefined || !f.connected || f.lastSyncMs === null;
  });
  if (rows.length === 0 && unsynced.length === providers.length) {
    throw new Error(`${unsynced.join(", ")} not synced`);
  }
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
    unboundServices: declared.filter((c) => c.featureFlags.length === 0).map((c) => c.serviceId),
  };
}

function hasIncidentBindings(c: ServiceConfig): boolean {
  return (
    c.pagerdutyServices.length > 0 ||
    c.jsmAlertTags.length > 0 ||
    c.sentryProjects.length > 0 ||
    c.dataModels.length > 0
  );
}

export function incidentsLane(db: Database, declared: readonly ServiceConfig[]): IncidentRow[] {
  const any = db.query("SELECT 1 AS one FROM incident_record LIMIT 1").get();
  if (any === null) throw new Error("no incident data");
  return declared.map((c) => {
    if (!hasIncidentBindings(c)) return { id: c.serviceId, kind: "no_bindings" };
    const open = listRecords(db, { open: true, service: c.serviceId, limit: INCIDENT_CAP + 1 });
    return {
      id: c.serviceId,
      kind: "count",
      open: Math.min(open.length, INCIDENT_CAP),
      capped: open.length > INCIDENT_CAP,
    };
  });
}
