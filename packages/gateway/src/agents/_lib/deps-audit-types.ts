/**
 * The typed result of `nimbus deps audit-history <pkg>` (Phase 12 slice 8, W9/W10), shared by the assembly
 * (`deps-audit-history.ts`), the renderer and the IPC handler. Imports nothing at run time, so the renderer can take
 * it without a cycle through the assembly.
 */

import type { DepsGap } from "./deps-types.ts";

/** Versions shown per repository (newest arrival first); the rest are counted. */
export const DEPS_AUDIT_VERSIONS_CAP = 50;
/** Repositories (and unlinked local roots) shown; the rest are counted. */
export const DEPS_AUDIT_REPOS_CAP = 20;

export type DepsAuditSource = "merged_pr" | "local_manifest";

export const DEPS_AUDIT_SOURCE_LABELS: Readonly<Record<DepsAuditSource, string>> = {
  merged_pr: "merged PR",
  local_manifest: "local manifest (package.json, the checked-out branch)",
};

export interface DepsAuditIncident {
  readonly service: string;
  readonly title: string;
  readonly openedAtMs: number;
}

/** One version in place, from one source. Strings are raw (the renderer hardens them). */
export interface DepsAuditVersion {
  readonly source: DepsAuditSource;
  readonly version: string;
  readonly from: string | null;
  /** The merge (merged PR) or the first sync that saw it (local); null when not known. */
  readonly arrivedAtMs: number | null;
  /** The next arrival in the same source and manifest (or the entry's removal); null when there is none. */
  readonly departedAtMs: number | null;
  /** Local only: still the declared version at the last sync of its root. */
  readonly ongoing: boolean;
  /**
   * Local only: the root's latest sync did not write the entry (it was removed from the manifest, or that manifest was
   * not read: unreadable or invalid JSON, a directory not listed, past the manifest count or depth cap), or its row is
   * gone. The index cannot tell these apart.
   */
  readonly noLongerDeclared: boolean;
  /** Local only: the last sync that wrote the entry, for the version in place then; null otherwise. */
  readonly lastSeenAtMs: number | null;
  /** Departure (or, when ongoing, the read time) minus arrival; null when either end is not known. */
  readonly spanMs: number | null;
  readonly manifestPath: string | null;
  /** Merged PR only. */
  readonly pr: {
    readonly number: number;
    readonly title: string;
    readonly url: string | null;
  } | null;
  /** Incidents of an owning service opened within 7 days after the arrival (slice 7's rule). */
  readonly incidents: readonly DepsAuditIncident[];
  /** False when the window could not be fully checked: no arrival time, no owning service, or partial reads. */
  readonly incidentsKnown: boolean;
}

export interface DepsAuditRepo {
  /** The repository URN as stored (`github:owner/name`), or null for an unlinked local root. */
  readonly repoUrn: string | null;
  /** The local root, when no repository is linked to it. */
  readonly root: string | null;
  readonly owningServices: readonly string[];
  /** Newest arrival first, at most {@link DEPS_AUDIT_VERSIONS_CAP}. */
  readonly versions: readonly DepsAuditVersion[];
  readonly versionsTotal: number;
}

export interface DepsAuditHistory {
  readonly kind: "deps_audit_history";
  readonly pkg: string;
  readonly service: string | null;
  readonly readAtMs: number;
  /** At most {@link DEPS_AUDIT_REPOS_CAP}: linked repositories by URN, then unlinked roots by path. */
  readonly repos: readonly DepsAuditRepo[];
  readonly reposTotal: number;
  /** The merged bot-PR scan hit its cap: older merged bumps were not read. */
  readonly mergedScanTruncated: boolean;
  /** A local read hit its cap: some local entries, or the oldest history rows, were not read. */
  readonly localTruncated: boolean;
  readonly gaps: readonly DepsGap[];
}

export type DepsAuditHistoryResult =
  | ({ readonly ok: true } & DepsAuditHistory)
  | { readonly ok: false; readonly message: string };
