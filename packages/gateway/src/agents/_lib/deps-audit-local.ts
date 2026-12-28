/**
 * `nimbus deps audit-history`, source (b): the versions of the local `package.json` entries that declare a package,
 * from their `item_history` (Phase 12 slice 8, W9). Pure over {@link DepsAuditLocalReaders}.
 *
 * An entry the sync did not write at its root's latest sync (the filesystem sync never deletes a dependency row; it
 * stops refreshing it) is "not seen": removed from the manifest, or the manifest was not read that sync (unreadable,
 * invalid JSON, a directory not listed, past the manifest count or depth cap). It is shown with its own sync time.
 * An entry whose row is gone but whose history is left (`deps-audit-removed.ts`) ends at its `__deleted` row: "its
 * index entry was deleted".
 *
 * Stated bound (DEPS_AUDIT_BOUNDS): a root's latest sync is the newest `synced_at` of its dependency rows, since the
 * filesystem sync records no per-root sync time of its own. A sync that writes no dependency row for the root (its
 * manifests now declare nothing, or none was read) does not move it, so that root's last entries still show as current.
 */

import type {
  DepsAuditLocalReaders,
  DepsLocalDependency,
  DepsLocalHistoryRow,
} from "./deps-audit-queries.ts";
import type { DepsAuditVersion } from "./deps-audit-types.ts";

/** A version before the incident rule ran, keyed to its repository (shared with the merged-PR source). */
export type DepsAuditArrival = Omit<DepsAuditVersion, "incidents" | "incidentsKnown" | "spanMs"> & {
  readonly groupKey: string;
  readonly repoUrn: string | null;
  readonly root: string | null;
  readonly subject: string;
};

type Open = { version: string | null; from: string | null; at: number | null };

export type LocalStep = {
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
 * the kept local history (history began with slice 8, and rows older than `[index] history_retention_days` are
 * pruned): its first version's arrival is unknown. A `__deleted` row ends the version in place.
 */
export function localSteps(
  dep: Pick<DepsLocalDependency, "version">,
  rows: readonly DepsLocalHistoryRow[],
): LocalStep[] {
  const out: LocalStep[] = [];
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

type Declared = Pick<DepsAuditVersion, "ongoing" | "noLongerDeclared" | "lastSeenAtMs">;

/**
 * Whether the entry's last version is still declared: a gone row is not (ended at its `__deleted` row); a row the
 * root's latest sync did not write is not (last seen at its own sync); otherwise it is, as of that sync.
 */
function declaredState(
  dep: DepsLocalDependency,
  step: LocalStep,
  isLast: boolean,
  rootLast: number | null,
): Declared {
  if (!isLast) return { ongoing: step.ongoing, noLongerDeclared: false, lastSeenAtMs: null };
  if (dep.removed) return { ongoing: false, noLongerDeclared: true, lastSeenAtMs: null };
  const stale = dep.syncedAt !== null && rootLast !== null && dep.syncedAt < rootLast;
  if (stale && step.ongoing) {
    return { ongoing: false, noLongerDeclared: true, lastSeenAtMs: dep.syncedAt };
  }
  return {
    ongoing: step.ongoing,
    noLongerDeclared: false,
    lastSeenAtMs: step.ongoing ? dep.syncedAt : null,
  };
}

function entryArrivals(
  local: DepsAuditLocalReaders,
  d: DepsLocalDependency,
  rows: readonly DepsLocalHistoryRow[],
): DepsAuditArrival[] {
  const urn = local.repoUrnForRoot(d.repoRoot);
  const rootLast = d.removed ? null : local.rootLastSyncedAt(d.repoRoot);
  const steps = localSteps(d, rows).filter(
    (s): s is LocalStep & { version: string } => s.version !== null,
  );
  return steps.map((s, i) => ({
    source: "local_manifest",
    version: s.version,
    from: s.from,
    arrivedAtMs: s.arrivedAtMs,
    departedAtMs: s.departedAtMs,
    ...declaredState(d, s, i === steps.length - 1, rootLast),
    manifestPath: `${d.manifestPath} (${d.kind})`,
    pr: null,
    groupKey: urn === null ? `root:${d.repoRoot}` : urn.toLowerCase(),
    repoUrn: urn,
    root: urn === null ? d.repoRoot : null,
    subject: `${urn ?? d.repoRoot} ${d.manifestPath}`,
  }));
}

/** Every local version of `pkg`: current entries, then entries whose row is gone, each from its history. */
export function localArrivals(
  local: DepsAuditLocalReaders,
  pkg: string,
): { readonly arrivals: DepsAuditArrival[]; readonly truncated: boolean } {
  const current = local.localDependencies(pkg);
  const removed = local.removedDependencies(pkg);
  const deps = [...current.rows, ...removed.rows];
  const history = local.localHistory(deps.map((d) => d.itemId));
  const byItem = new Map<string, DepsLocalHistoryRow[]>();
  for (const r of history.rows) {
    const rows = byItem.get(r.itemId);
    if (rows === undefined) byItem.set(r.itemId, [r]);
    else rows.push(r);
  }
  return {
    arrivals: deps.flatMap((d) => entryArrivals(local, d, byItem.get(d.itemId) ?? [])),
    truncated: current.truncated || removed.truncated || history.truncated,
  };
}
