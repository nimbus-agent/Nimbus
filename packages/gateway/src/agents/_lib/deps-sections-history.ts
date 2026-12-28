/**
 * Sections 4 and 5 of `nimbus deps update` (Phase 12 slice 7, U7): the user's history with the package (past merged
 * bumps, their reverts, incidents after them, their CI) and this PR's CI. Pure over {@link DepsReaders}.
 *
 * Stated bounds: a revert is recognised by its exact title only (`Revert "<bump title>"`, optionally ` (#N)`), among
 * indexed PRs only; an incident is service-level (an `incident_record` of a service whose repos contain the bump's
 * repo, opened within 7 days after the merge), not file-level; past-bump CI is matched by branch only and is shown,
 * never scored. Every capped read that overflowed marks its data partial, and partial data never yields a "none".
 */

import { normalizePackage } from "../../security/findings/normalize.ts";
import type { ServiceView } from "../../servicecatalog/service-view.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import type {
  DepsCapped,
  DepsCiRun,
  DepsIncidentRow,
  DepsPrScan,
  DepsReaders,
} from "./deps-queries.ts";
import { depsGap, prSubject } from "./deps-sections.ts";
import {
  DEPS_HISTORY_CAP,
  DEPS_INCIDENT_WINDOW_MS,
  DEPS_INCIDENTS_PER_SERVICE,
  DEPS_TEXT_CAPS,
  type DepsBump,
  type DepsCiSection,
  type DepsCiSummary,
  type DepsGap,
  type DepsHistorySection,
  type DepsPastBump,
  type DepsPrRow,
} from "./deps-types.ts";

const REVERT_SUFFIX = /^ \(#\d+\)$/;

/** `candidate` is exactly `Revert "<bumpTitle>"`, optionally followed by ` (#<digits>)`. No substring match. */
export function isRevertTitle(candidate: string, bumpTitle: string): boolean {
  const head = `Revert "${bumpTitle}"`;
  if (!candidate.startsWith(head)) return false;
  const rest = candidate.slice(head.length);
  return rest === "" || REVERT_SUFFIX.test(rest);
}

/**
 * The latest run per workflow (runs arrive newest first): any failure → failure; else any running → running; else
 * every one succeeded → success; else (cancelled, unknown, or no run) unknown. A truncated read keeps only a
 * failure: a workflow past the cap could have failed, so "running" and "success" are not known then.
 */
export function ciSummary(read: DepsCapped<DepsCiRun>): DepsCiSummary {
  const latest = new Map<string, string>();
  for (const r of read.rows) if (!latest.has(r.workflow)) latest.set(r.workflow, r.conclusion);
  const states = [...latest.values()];
  const complete = !read.truncated;
  if (states.length === 0) return { state: "unknown", runs: 0, complete };
  let state: DepsCiSummary["state"] = "unknown";
  if (states.includes("failure")) state = "failure";
  else if (complete && states.includes("running")) state = "running";
  else if (complete && states.every((s) => s === "success")) state = "success";
  return { state, runs: states.length, complete };
}

/** This PR's CI on its head commit; null when the head commit is not known. */
export function prCiSection(
  readers: DepsReaders,
  p: { readonly repo: string; readonly headSha: string | null },
): DepsCiSection {
  if (p.headSha === null) return null;
  return ciSummary(readers.ciRunsByHeadSha(p.repo, p.headSha));
}

/**
 * Incident records per service, read once per brief: newest first, the first 500 kept, whether more exist, and
 * whether any record (kept or cut) has no open time.
 */
export type IncidentCache = Map<
  string,
  DepsCapped<DepsIncidentRow> & { readonly undated: boolean }
>;

function incidentsOf(
  readers: IncidentReaders,
  svc: string,
  cache: IncidentCache,
  gaps: DepsGap[],
): DepsCapped<DepsIncidentRow> & { readonly undated: boolean } {
  const hit = cache.get(svc);
  if (hit !== undefined) return hit;
  const rows = readers.incidentRecords(svc);
  const truncated = rows.length > DEPS_INCIDENTS_PER_SERVICE;
  if (truncated) gaps.push(depsGap("history_incidents_truncated", svc));
  const undated = readers.undatedIncident(svc);
  if (undated) gaps.push(depsGap("history_incidents_undated", svc));
  const kept = { rows: rows.slice(0, DEPS_INCIDENTS_PER_SERVICE), truncated, undated };
  cache.set(svc, kept);
  return kept;
}

/**
 * Whether a truncated read still covers a window starting at `start`: every record at or after the oldest kept
 * open time was read, except ties at that very time (cut by id), so the window must start strictly after it.
 */
function coversFrom(read: DepsCapped<DepsIncidentRow>, start: number): boolean {
  if (!read.truncated) return true;
  let oldest: number | null = null;
  for (const r of read.rows) {
    if (r.openedAtMs !== null && (oldest === null || r.openedAtMs < oldest)) oldest = r.openedAtMs;
  }
  return oldest !== null && start > oldest;
}

/** Service ids whose `ServiceView.repos` contain the repository URN (`<provider>:<id>`), case-folded, sorted. */
export function owningServicesOfUrn(views: readonly ServiceView[], repoUrn: string): string[] {
  const urn = repoUrn.toLowerCase();
  return views
    .filter((v) => v.repos.some((r) => r.toLowerCase() === urn))
    .map((v) => v.id)
    .sort(codeUnitCompare);
}

function owningServices(views: readonly ServiceView[], repo: string): string[] {
  return owningServicesOfUrn(views, `github:${repo}`);
}

export type IncidentReaders = Pick<DepsReaders, "incidentRecords" | "undatedIncident">;

/** What the incident rule reads and where it reports its gaps (shared with `nimbus deps audit-history`). */
export interface IncidentWindowContext {
  readonly readers: IncidentReaders;
  readonly incidents: IncidentCache;
  readonly gaps: DepsGap[];
  /** When the brief reads the index (epoch ms): a window that has not ended by then is not yet known clear. */
  readonly readAtMs: number;
}

interface PastContext extends IncidentWindowContext {
  readonly readers: DepsReaders;
  readonly views: readonly ServiceView[];
}

export type PastIncidents = Pick<DepsPastBump, "incidents" | "incidentsComplete">;

function pastIncidents(p: DepsPrRow, services: readonly string[], ctx: PastContext): PastIncidents {
  if (p.mergedAt === null) {
    ctx.gaps.push(depsGap("history_no_merged_at", prSubject(p)));
    return { incidents: [], incidentsComplete: false };
  }
  return incidentsAfter(p.mergedAt, services, ctx, prSubject(p));
}

/**
 * Slice 7's incident rule for one arrival at `start` (a merge): incidents of the given services opened within
 * {@link DEPS_INCIDENT_WINDOW_MS} after it. Incomplete (never "none followed") when a read does not cover the window,
 * a service has an undated record, or the window has not ended by `readAtMs`; each reason is a gap on `subject`.
 */
export function incidentsAfter(
  start: number,
  services: readonly string[],
  ctx: IncidentWindowContext,
  subject: string,
): PastIncidents {
  const end = start + DEPS_INCIDENT_WINDOW_MS;
  const incidents: { service: string; title: string; openedAtMs: number }[] = [];
  let partial = false;
  let undated = false;
  for (const svc of services) {
    const read = incidentsOf(ctx.readers, svc, ctx.incidents, ctx.gaps);
    if (!coversFrom(read, start)) partial = true;
    // An undated record may have opened inside the window: its absence from the list is not "none followed".
    if (read.undated) undated = true;
    for (const r of read.rows) {
      const at = r.openedAtMs;
      if (at !== null && at >= start && at <= end) {
        incidents.push({ service: svc, title: r.title, openedAtMs: at });
      }
    }
  }
  if (partial) ctx.gaps.push(depsGap("history_incidents_partial", subject));
  const complete = !partial && !undated;
  // A window still open at read time can still gain an incident: an incident found so far counts, but none found
  // yet is not "none followed".
  if (end > ctx.readAtMs) {
    ctx.gaps.push(depsGap("history_window_open", subject));
    return { incidents, incidentsComplete: false };
  }
  return { incidents, incidentsComplete: complete };
}

function pastBumpOf(p: DepsPrRow, b: DepsBump, ctx: PastContext): DepsPastBump {
  const matchTitle = p.matchTitle;
  const candidates =
    matchTitle === null ? { rows: [], truncated: false } : ctx.readers.revertCandidates(p.repo);
  if (candidates.truncated) ctx.gaps.push(depsGap("reverts_truncated", p.repo));
  if (matchTitle === null) ctx.gaps.push(depsGap("reverts_title_too_long", prSubject(p)));
  const reverts = candidates.rows
    .filter((c) => matchTitle !== null && isRevertTitle(c.title, matchTitle))
    .map((c) => ({ number: c.number, title: c.title.slice(0, DEPS_TEXT_CAPS.title) }));
  const services = owningServices(ctx.views, p.repo);
  const runs =
    p.branch === null
      ? { rows: [], truncated: false }
      : ctx.readers.ciRunsByBranch(p.repo, p.branch);
  if (runs.truncated) ctx.gaps.push(depsGap("ci_truncated", prSubject(p)));
  return {
    repo: p.repo,
    number: p.number,
    title: p.title,
    from: b.from,
    to: b.to,
    mergedAt: p.mergedAt,
    reverts,
    revertsComplete: matchTitle !== null && !candidates.truncated,
    ...pastIncidents(p, services, ctx),
    owningServices: services,
    ci: runs.rows.length === 0 ? null : ciSummary(runs),
  };
}

type PastMatch = { readonly pr: DepsPrRow; readonly bump: DepsBump };
/** Per merged scan: package key → matching past bumps, newest first, built once (a brief re-asks per bump). */
const mergedIndexes = new WeakMap<readonly DepsPrRow[], Map<string, PastMatch[]>>();

function pastMatches(merged: readonly DepsPrRow[], key: string): readonly PastMatch[] {
  let index = mergedIndexes.get(merged);
  if (index === undefined) {
    index = new Map();
    for (const p of merged) {
      if (p.repo === "" || p.number === 0) continue;
      const seen = new Set<string>();
      for (const b of p.bumps ?? []) {
        const k = normalizePackage(b.ecosystem, b.package);
        if (k === null || seen.has(k)) continue;
        seen.add(k);
        index.set(k, [...(index.get(k) ?? []), { pr: p, bump: b }]);
      }
    }
    mergedIndexes.set(merged, index);
  }
  return index.get(key) ?? [];
}

/**
 * §4 for one bump, over the merged bot PRs the brief read once (newest merge first). `incidentsKnown` is true only
 * when there is a past bump and every one shown has a merge time, at least one owning service, and incident reads
 * that cover its window.
 */
export function historySection(
  readers: DepsReaders,
  bump: DepsBump,
  merged: DepsPrScan,
  readAtMs: number,
  incidents: IncidentCache = new Map(),
): {
  readonly section: DepsHistorySection;
  readonly incidentsKnown: boolean;
  readonly gaps: DepsGap[];
} {
  const key = normalizePackage(bump.ecosystem, bump.package);
  const matches = key === null ? [] : pastMatches(merged.rows, key);
  const gaps: DepsGap[] = [];
  const ctx: PastContext = { readers, views: readers.serviceViews(), incidents, gaps, readAtMs };
  const past = matches.slice(0, DEPS_HISTORY_CAP).map((m) => pastBumpOf(m.pr, m.bump, ctx));
  const unmatchedCi = past.filter((p) => p.ci === null).length;
  if (unmatchedCi > 0) gaps.push(depsGap("ci_past_unknown", bump.package, unmatchedCi));
  const incidentsKnown =
    past.length > 0 &&
    past.every((p) => p.mergedAt !== null && p.owningServices.length > 0 && p.incidentsComplete);
  return {
    section: { past, total: matches.length, totalIsLowerBound: merged.truncated },
    incidentsKnown,
    gaps,
  };
}
