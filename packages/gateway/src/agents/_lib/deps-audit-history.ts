/**
 * `nimbus deps audit-history <pkg>` (Phase 12 slice 8, W9/W10): per repository, every version of a package the index
 * knows of, from two labelled sources, each with how long it was in place and the incidents slice 7's rule correlates
 * with its arrival. Pure over {@link DepsAuditReaders}; a plain read, not an agent brief (no model, no outside call).
 *
 * Sources: (a) merged dependency-bot PRs that bumped the package (any bot; matched per ecosystem as slice 7 does), the
 * version arriving at the merge; (b) the `version` history of the local `package.json` entries that declare it
 * (`item_history`, tracked since this release; npm only), the version arriving when a sync first saw it. A version's
 * span runs from its arrival to the next arrival in the same source and manifest. Stated bounds: no deploy record per
 * package exists, so a span is "in the merged branch" or "in the local manifest", never "deployed"; a local entry
 * removed from its manifest leaves the index and its history is not shown.
 */

import type { ServiceView } from "../../servicecatalog/service-view.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import type {
  DepsAuditLocalReaders,
  DepsLocalDependency,
  DepsLocalHistoryRow,
} from "./deps-audit-queries.ts";
import {
  DEPS_AUDIT_REPOS_CAP,
  DEPS_AUDIT_VERSIONS_CAP,
  type DepsAuditHistoryResult,
  type DepsAuditRepo,
  type DepsAuditVersion,
} from "./deps-audit-types.ts";
import type { DepsReaders } from "./deps-queries.ts";
import { bumpMatchesPkg, depsGap, prSubject, resolveDepsService } from "./deps-sections.ts";
import {
  type IncidentCache,
  type IncidentWindowContext,
  incidentsAfter,
  owningServicesOfUrn,
} from "./deps-sections-history.ts";
import type { DepsGap, DepsPrRow } from "./deps-types.ts";

export interface DepsAuditReaders {
  readonly deps: Pick<
    DepsReaders,
    "mergedBotPrs" | "serviceViews" | "incidentRecords" | "undatedIncident"
  >;
  readonly local: DepsAuditLocalReaders;
}

/** A version before the incident rule ran, keyed to its repository. */
type Arrival = Omit<DepsAuditVersion, "incidents" | "incidentsKnown" | "spanMs"> & {
  readonly groupKey: string;
  readonly repoUrn: string | null;
  readonly root: string | null;
  readonly subject: string;
};

// ---- (a) merged PRs ---------------------------------------------------------------------------------------------------

type MergedArrival = Omit<Arrival, "departedAtMs" | "ongoing">;

function mergedArrivals(rows: readonly DepsPrRow[], pkg: string): MergedArrival[] {
  const out: MergedArrival[] = [];
  for (const p of rows) {
    if (p.repo === "" || p.number === 0) continue;
    const urn = `github:${p.repo}`;
    const seen = new Set<string>();
    for (const b of p.bumps ?? []) {
      const manifest = b.manifestPath ?? "";
      if (!bumpMatchesPkg(b, pkg) || seen.has(manifest)) continue;
      seen.add(manifest);
      out.push({
        source: "merged_pr",
        version: b.to,
        from: b.from,
        arrivedAtMs: p.mergedAt,
        manifestPath: b.manifestPath,
        pr: { number: p.number, title: p.title, url: p.url },
        groupKey: urn.toLowerCase(),
        repoUrn: urn,
        root: null,
        subject: prSubject(p),
      });
    }
  }
  return out;
}

const byArrival = (
  a: { arrivedAtMs: number | null },
  b: { arrivedAtMs: number | null },
): number => {
  if (a.arrivedAtMs === b.arrivedAtMs) return 0;
  if (a.arrivedAtMs === null) return 1;
  if (b.arrivedAtMs === null) return -1;
  return a.arrivedAtMs - b.arrivedAtMs;
};

/** Each merged bump departs at the next dated merge in the same repository and manifest. */
function withMergedDepartures(arrivals: readonly MergedArrival[]): Arrival[] {
  const timelines = new Map<string, MergedArrival[]>();
  for (const a of arrivals) {
    const k = `${a.groupKey}\n${a.manifestPath ?? ""}`;
    timelines.set(k, [...(timelines.get(k) ?? []), a]);
  }
  const out: Arrival[] = [];
  for (const line of timelines.values()) {
    const sorted = [...line].sort(byArrival);
    sorted.forEach((a, i) => {
      const next = a.arrivedAtMs === null ? undefined : sorted[i + 1];
      out.push({ ...a, departedAtMs: next?.arrivedAtMs ?? null, ongoing: false });
    });
  }
  return out;
}

// ---- (b) the local manifest -------------------------------------------------------------------------------------------

type Open = { version: string | null; from: string | null; at: number | null };
type Step = {
  version: string | null;
  from: string | null;
  arrivedAtMs: number | null;
  departedAtMs: number | null;
  ongoing: boolean;
};

/** The version an entry had from row `i` on: the old value of its next `version` change, else the current one. */
function versionFrom(
  rows: readonly DepsLocalHistoryRow[],
  i: number,
  current: string | null,
): string | null {
  for (let j = i + 1; j < rows.length; j++) {
    const r = rows[j];
    if (r?.key === "version") return r.oldValue;
    if (r?.key === "__created") return null;
  }
  return current;
}

/**
 * One entry's versions from its history rows (observation order). With no `__created` row first, the entry predates
 * local history: its first version's arrival is unknown. A `__deleted` row ends the version in place.
 */
export function localSteps(dep: DepsLocalDependency, rows: readonly DepsLocalHistoryRow[]): Step[] {
  const out: Step[] = [];
  let open: Open | null =
    rows[0]?.key === "__created"
      ? null
      : { version: versionFrom(rows, -1, dep.version), from: null, at: null };
  const close = (at: number): void => {
    if (open?.version != null) {
      out.push({
        version: open.version,
        from: open.from,
        arrivedAtMs: open.at,
        departedAtMs: at,
        ongoing: false,
      });
    }
    open = null;
  };
  rows.forEach((r, i) => {
    if (r.key === "__created") {
      close(r.observedAtMs);
      open = { version: versionFrom(rows, i, dep.version), from: null, at: r.observedAtMs };
    } else if (r.key === "__deleted") {
      close(r.observedAtMs);
    } else {
      close(r.observedAtMs);
      if (r.newValue !== null) open = { version: r.newValue, from: r.oldValue, at: r.observedAtMs };
    }
  });
  const last = open as Open | null;
  if (last?.version != null) {
    out.push({
      version: last.version,
      from: last.from,
      arrivedAtMs: last.at,
      departedAtMs: null,
      ongoing: true,
    });
  }
  return out;
}

function localArrivals(
  local: DepsAuditLocalReaders,
  pkg: string,
): { readonly arrivals: Arrival[]; readonly truncated: boolean } {
  const deps = local.localDependencies(pkg);
  const history = local.localHistory(deps.rows.map((d) => d.itemId));
  const byItem = new Map<string, DepsLocalHistoryRow[]>();
  for (const r of history.rows) byItem.set(r.itemId, [...(byItem.get(r.itemId) ?? []), r]);
  const arrivals: Arrival[] = [];
  for (const d of deps.rows) {
    const urn = local.repoUrnForRoot(d.repoRoot);
    const manifestPath = `${d.manifestPath} (${d.kind})`;
    for (const s of localSteps(d, byItem.get(d.itemId) ?? [])) {
      if (s.version === null) continue;
      arrivals.push({
        source: "local_manifest",
        version: s.version,
        from: s.from,
        arrivedAtMs: s.arrivedAtMs,
        departedAtMs: s.departedAtMs,
        ongoing: s.ongoing,
        manifestPath,
        pr: null,
        groupKey: urn === null ? `root:${d.repoRoot}` : urn.toLowerCase(),
        repoUrn: urn,
        root: urn === null ? d.repoRoot : null,
        subject: `${urn ?? d.repoRoot} ${d.manifestPath}`,
      });
    }
  }
  return { arrivals, truncated: deps.truncated || history.truncated };
}

// ---- assembly ---------------------------------------------------------------------------------------------------------

function spanOf(a: Arrival, readAtMs: number): number | null {
  if (a.arrivedAtMs === null) return null;
  if (a.departedAtMs !== null) return a.departedAtMs - a.arrivedAtMs;
  return a.ongoing ? Math.max(0, readAtMs - a.arrivedAtMs) : null;
}

function withIncidents(
  a: Arrival,
  services: readonly string[],
  ctx: IncidentWindowContext,
): DepsAuditVersion {
  const { groupKey: _g, repoUrn: _r, root: _o, subject, ...v } = a;
  const base = { ...v, spanMs: spanOf(a, ctx.readAtMs) };
  if (a.arrivedAtMs === null) {
    if (a.source === "merged_pr") ctx.gaps.push(depsGap("history_no_merged_at", subject));
    return { ...base, incidents: [], incidentsKnown: false };
  }
  const found = incidentsAfter(a.arrivedAtMs, services, ctx, subject);
  return {
    ...base,
    incidents: found.incidents,
    incidentsKnown: services.length > 0 && found.incidentsComplete,
  };
}

/** Newest arrival first (unknown last), then source, manifest and version, so the order is total. */
function newestFirst(a: Arrival, b: Arrival): number {
  const unknown = Number(a.arrivedAtMs === null) - Number(b.arrivedAtMs === null);
  return (
    unknown ||
    byArrival(b, a) ||
    codeUnitCompare(a.source, b.source) ||
    codeUnitCompare(a.manifestPath ?? "", b.manifestPath ?? "") ||
    codeUnitCompare(a.version, b.version)
  );
}

function repoOf(
  group: readonly Arrival[],
  views: readonly ServiceView[],
  ctx: IncidentWindowContext,
): DepsAuditRepo {
  const first = group[0] as Arrival;
  // A linked group takes the merged PRs' spelling of the URN when it has one (the local root's may differ in case).
  const urn = group.find((a) => a.source === "merged_pr")?.repoUrn ?? first.repoUrn;
  const services = urn === null ? [] : owningServicesOfUrn(views, urn);
  const shown = [...group].sort(newestFirst).slice(0, DEPS_AUDIT_VERSIONS_CAP);
  return {
    repoUrn: urn,
    root: first.root,
    owningServices: services,
    versions: shown.map((a) => withIncidents(a, services, ctx)),
    versionsTotal: group.length,
  };
}

/** Linked repositories by URN, then unlinked roots by path. */
function repoOrder(a: readonly Arrival[], b: readonly Arrival[]): number {
  const ka = a[0] as Arrival;
  const kb = b[0] as Arrival;
  if ((ka.root === null) !== (kb.root === null)) return ka.root === null ? -1 : 1;
  return codeUnitCompare(ka.groupKey, kb.groupKey);
}

function serviceRepos(
  views: readonly ServiceView[],
  service: string | undefined,
):
  | { readonly ok: true; readonly id: string | null; readonly repos: ReadonlySet<string> | null }
  | {
      readonly ok: false;
      readonly message: string;
    } {
  if (service === undefined) return { ok: true, id: null, repos: null };
  const found = resolveDepsService(views, service);
  if (!found.ok) return found;
  return {
    ok: true,
    id: found.view.id,
    repos: new Set(found.view.repos.map((r) => r.toLowerCase())),
  };
}

export function assembleDepsAuditHistory(
  readers: DepsAuditReaders,
  input: { readonly pkg: string; readonly service?: string; readonly readAtMs: number },
): DepsAuditHistoryResult {
  const views = readers.deps.serviceViews();
  const scope = serviceRepos(views, input.service);
  if (!scope.ok) return scope;
  const pkg = input.pkg.trim();
  const merged = readers.deps.mergedBotPrs();
  const local = localArrivals(readers.local, pkg);
  const all = [...withMergedDepartures(mergedArrivals(merged.rows, pkg)), ...local.arrivals];
  const groups = new Map<string, Arrival[]>();
  for (const a of all) {
    // `--service` keeps that service's repositories only; an unlinked root belongs to no service.
    if (scope.repos !== null && (a.repoUrn === null || !scope.repos.has(a.groupKey))) continue;
    groups.set(a.groupKey, [...(groups.get(a.groupKey) ?? []), a]);
  }
  const gaps: DepsGap[] = [];
  if (merged.truncated) gaps.push(depsGap("history_scan_cap"));
  const incidents: IncidentCache = new Map();
  const ctx: IncidentWindowContext = {
    readers: readers.deps,
    incidents,
    gaps,
    readAtMs: input.readAtMs,
  };
  const ordered = [...groups.values()].sort(repoOrder);
  return {
    ok: true,
    kind: "deps_audit_history",
    pkg,
    service: scope.id,
    readAtMs: input.readAtMs,
    repos: ordered.slice(0, DEPS_AUDIT_REPOS_CAP).map((g) => repoOf(g, views, ctx)),
    reposTotal: ordered.length,
    mergedScanTruncated: merged.truncated,
    localTruncated: local.truncated,
    gaps,
  };
}
