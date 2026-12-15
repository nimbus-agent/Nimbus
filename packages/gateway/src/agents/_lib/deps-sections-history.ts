/**
 * Sections 4 and 5 of `nimbus deps update` (Phase 12 slice 7, U7): the user's history with the package (past merged
 * bumps, their reverts, incidents after them, their CI) and this PR's CI. Pure over {@link DepsReaders}.
 *
 * Stated bounds: a revert is recognised by its exact title only (`Revert "<bump title>"`, optionally ` (#N)`), among
 * indexed PRs only; an incident is service-level (an `incident_record` of a service whose repos contain the bump's
 * repo, opened within 7 days after the merge), not file-level; past-bump CI is matched by branch only and is shown,
 * never scored.
 */
import { normalizePackage } from "../../security/findings/normalize.ts";
import type { ServiceView } from "../../servicecatalog/service-view.ts";
import type { DepsCiRun, DepsIncidentRow, DepsReaders } from "./deps-queries.ts";
import { depsGap, prSubject } from "./deps-sections.ts";
import {
  DEPS_HISTORY_CAP,
  DEPS_INCIDENT_WINDOW_MS,
  DEPS_INCIDENTS_PER_SERVICE,
  type DepsBump,
  type DepsCiSection,
  type DepsCiSummary,
  type DepsGap,
  type DepsHistorySection,
  type DepsPastBump,
  type DepsPrRow,
} from "./deps-types.ts";

const REVERT_SUFFIX = /^ \(#[0-9]+\)$/;

/** `candidate` is exactly `Revert "<bumpTitle>"`, optionally followed by ` (#<digits>)`. No substring match. */
export function isRevertTitle(candidate: string, bumpTitle: string): boolean {
  const head = `Revert "${bumpTitle}"`;
  if (!candidate.startsWith(head)) return false;
  const rest = candidate.slice(head.length);
  return rest === "" || REVERT_SUFFIX.test(rest);
}

/** The latest run per workflow (runs arrive newest first): any failure → failure; else any running → running; else
 * every one succeeded → success; else (cancelled, unknown, or no run) unknown. */
export function ciSummary(runs: readonly DepsCiRun[]): DepsCiSummary {
  const latest = new Map<string, string>();
  for (const r of runs) if (!latest.has(r.workflow)) latest.set(r.workflow, r.conclusion);
  const states = [...latest.values()];
  if (states.length === 0) return { state: "unknown", runs: 0 };
  let state: DepsCiSummary["state"] = "unknown";
  if (states.includes("failure")) state = "failure";
  else if (states.includes("running")) state = "running";
  else if (states.every((s) => s === "success")) state = "success";
  return { state, runs: states.length };
}

/** This PR's CI on its head commit; null when the head commit is not known. */
export function prCiSection(
  readers: DepsReaders,
  p: { readonly repo: string; readonly headSha: string | null },
): DepsCiSection {
  if (p.headSha === null) return null;
  return ciSummary(readers.ciRunsByHeadSha(p.repo, p.headSha));
}

function samePackage(a: DepsBump, b: DepsBump): boolean {
  const ka = normalizePackage(a.ecosystem, a.package);
  return ka !== null && ka === normalizePackage(b.ecosystem, b.package);
}

/** Incident records per service, read once per brief: newest first, the first 500 kept. */
export type IncidentCache = Map<string, readonly DepsIncidentRow[]>;

function incidentsOf(
  readers: DepsReaders,
  svc: string,
  cache: IncidentCache,
  gaps: DepsGap[],
): readonly DepsIncidentRow[] {
  const hit = cache.get(svc);
  if (hit !== undefined) return hit;
  const rows = readers.incidentRecords(svc);
  if (rows.length > DEPS_INCIDENTS_PER_SERVICE)
    gaps.push(depsGap("history_incidents_truncated", svc));
  const kept = rows.slice(0, DEPS_INCIDENTS_PER_SERVICE);
  cache.set(svc, kept);
  return kept;
}

function owningServices(views: readonly ServiceView[], repo: string): string[] {
  const urn = `github:${repo}`.toLowerCase();
  return views
    .filter((v) => v.repos.some((r) => r.toLowerCase() === urn))
    .map((v) => v.id)
    .sort();
}

interface PastContext {
  readonly readers: DepsReaders;
  readonly views: readonly ServiceView[];
  readonly incidents: IncidentCache;
  readonly gaps: DepsGap[];
}

function pastBumpOf(p: DepsPrRow, b: DepsBump, ctx: PastContext): DepsPastBump {
  const reverts = ctx.readers
    .revertCandidates(p.repo)
    .filter((c) => isRevertTitle(c.title, p.title))
    .map((c) => ({ number: c.number, title: c.title }));
  const services = owningServices(ctx.views, p.repo);
  const incidents: { service: string; title: string; openedAtMs: number }[] = [];
  if (p.mergedAt === null) {
    ctx.gaps.push(depsGap("history_no_merged_at", prSubject(p)));
  } else {
    const end = p.mergedAt + DEPS_INCIDENT_WINDOW_MS;
    for (const svc of services) {
      for (const r of incidentsOf(ctx.readers, svc, ctx.incidents, ctx.gaps)) {
        const at = r.openedAtMs;
        if (at !== null && at >= p.mergedAt && at <= end) {
          incidents.push({ service: svc, title: r.title, openedAtMs: at });
        }
      }
    }
  }
  const runs = p.branch === null ? [] : ctx.readers.ciRunsByBranch(p.repo, p.branch);
  return {
    repo: p.repo,
    number: p.number,
    title: p.title,
    from: b.from,
    to: b.to,
    mergedAt: p.mergedAt,
    reverts,
    incidents,
    owningServices: services,
    ci: runs.length === 0 ? null : ciSummary(runs),
  };
}

/**
 * §4 for one bump, over the merged bot PRs the brief read once (newest merge first). `incidentsKnown` is true only
 * when there is a past bump and every one shown has a merge time and at least one owning service.
 */
export function historySection(
  readers: DepsReaders,
  bump: DepsBump,
  merged: readonly DepsPrRow[],
  incidents: IncidentCache = new Map(),
): {
  readonly section: DepsHistorySection;
  readonly incidentsKnown: boolean;
  readonly gaps: DepsGap[];
} {
  const matches: { pr: DepsPrRow; bump: DepsBump }[] = [];
  for (const p of merged) {
    if (p.repo === "" || p.number === 0) continue;
    const hit = p.bumps?.find((b) => samePackage(b, bump));
    if (hit !== undefined) matches.push({ pr: p, bump: hit });
  }
  const gaps: DepsGap[] = [];
  const ctx: PastContext = { readers, views: readers.serviceViews(), incidents, gaps };
  const past = matches.slice(0, DEPS_HISTORY_CAP).map((m) => pastBumpOf(m.pr, m.bump, ctx));
  const unmatchedCi = past.filter((p) => p.ci === null).length;
  if (unmatchedCi > 0) gaps.push(depsGap("ci_past_unknown", bump.package, unmatchedCi));
  const incidentsKnown =
    past.length > 0 && past.every((p) => p.mergedAt !== null && p.owningServices.length > 0);
  return { section: { past, total: matches.length }, incidentsKnown, gaps };
}
