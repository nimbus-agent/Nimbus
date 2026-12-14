/** Read side of the normalized findings store: read-time repo attribution and cross-scanner merging (Phase 12). */

import type { Database } from "bun:sqlite";
import {
  compareCodeUnits,
  type FindingKind,
  type FindingSeverity,
  type FindingSource,
  type FindingStatus,
} from "./normalize.ts";

export interface FindingRow {
  readonly itemId: string;
  readonly source: FindingSource;
  readonly kind: FindingKind;
  readonly severity: FindingSeverity;
  readonly rawSeverity: string | null;
  readonly status: FindingStatus;
  readonly rawStatus: string | null;
  readonly packageKey: string | null;
  readonly packageVersion: string | null;
  readonly fixedVersion: string | null;
  readonly repoUrn: string | null;
  readonly projectRef: string | null;
  readonly filePath: string | null;
  readonly line: number | null;
  readonly rule: string | null;
  readonly confidence: string | null;
  readonly exploitSignal: string | null;
  readonly dedupeKey: string | null;
  readonly firstSeen: number;
  readonly lastSeen: number;
  readonly resolvedAt: number | null;
  readonly advisoryIds: readonly string[];
  readonly effectiveRepoUrn: string | null;
}

export interface FindingGroup {
  readonly groupKey: string;
  readonly members: readonly FindingRow[];
  readonly sources: readonly FindingSource[];
  readonly severity: FindingSeverity;
  readonly firstSeen: number;
  readonly effectiveRepoUrn: string | null;
}

export const SEVERITY_RANK: Readonly<Record<FindingSeverity, number>> = {
  info: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};
const CHUNK = 500;

interface DbRow {
  item_id: string;
  source: FindingSource;
  kind: FindingKind;
  severity: FindingSeverity;
  raw_severity: string | null;
  status: FindingStatus;
  raw_status: string | null;
  package: string | null;
  package_version: string | null;
  fixed_version: string | null;
  repo_urn: string | null;
  project_ref: string | null;
  file_path: string | null;
  line: number | null;
  rule: string | null;
  confidence: string | null;
  exploit_signal: string | null;
  dedupe_key: string | null;
  first_seen: number;
  last_seen: number;
  resolved_at: number | null;
}

function loadAdvisories(db: Database, ids: readonly string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const stmt = db.prepare(
      `SELECT item_id, advisory_id FROM security_finding_advisory WHERE item_id IN (${chunk.map(() => "?").join(",")}) ORDER BY item_id, advisory_id`,
    );
    try {
      for (const r of stmt.all(...chunk) as { item_id: string; advisory_id: string }[]) {
        const list = out.get(r.item_id) ?? [];
        list.push(r.advisory_id);
        out.set(r.item_id, list);
      }
    } finally {
      stmt.finalize();
    }
  }
  return out;
}

function toRow(
  r: DbRow,
  advisoryIds: readonly string[],
  projectRepos: Readonly<Record<string, string>>,
): FindingRow {
  const mapped = r.project_ref === null ? undefined : projectRepos[r.project_ref];
  const effective = r.repo_urn ?? mapped ?? null;
  return {
    itemId: r.item_id,
    source: r.source,
    kind: r.kind,
    severity: r.severity,
    rawSeverity: r.raw_severity,
    status: r.status,
    rawStatus: r.raw_status,
    packageKey: r.package,
    packageVersion: r.package_version,
    fixedVersion: r.fixed_version,
    repoUrn: r.repo_urn,
    projectRef: r.project_ref,
    filePath: r.file_path,
    line: r.line,
    rule: r.rule,
    confidence: r.confidence,
    exploitSignal: r.exploit_signal,
    dedupeKey: r.dedupe_key,
    firstSeen: r.first_seen,
    lastSeen: r.last_seen,
    resolvedAt: r.resolved_at,
    advisoryIds,
    effectiveRepoUrn: effective === null ? null : effective.toLowerCase(),
  };
}

function isMergeable(r: FindingRow): boolean {
  return (
    (r.kind === "vuln" || r.kind === "license") &&
    r.effectiveRepoUrn !== null &&
    r.packageKey !== null &&
    r.advisoryIds.length > 0
  );
}

const cves = (r: FindingRow): string[] => r.advisoryIds.filter((a) => a.startsWith("CVE-"));

/** Two mergeable rows of one (package, repo) bucket are one finding: a shared CVE, or (neither has a CVE) a shared id. */
function sameFinding(a: FindingRow, b: FindingRow): boolean {
  const ca = cves(a);
  const cb = cves(b);
  if (ca.length > 0 || cb.length > 0) return ca.some((c) => cb.includes(c));
  return a.advisoryIds.some((x) => b.advisoryIds.includes(x));
}

function find(parent: number[], i: number): number {
  let root = i;
  while (parent[root] !== root) root = parent[root] ?? root;
  let cur = i;
  while (parent[cur] !== root) {
    const next = parent[cur] ?? root;
    parent[cur] = root;
    cur = next;
  }
  return root;
}

// Unions every pair of rows in one (package, repo) bucket that are the same finding.
function unionBucket(rows: readonly FindingRow[], parent: number[], idx: readonly number[]): void {
  for (let x = 0; x < idx.length; x++) {
    const i = idx[x];
    const a = i === undefined ? undefined : rows[i];
    if (i === undefined || a === undefined) continue;
    for (let y = x + 1; y < idx.length; y++) {
      const j = idx[y];
      const b = j === undefined ? undefined : rows[j];
      if (j !== undefined && b !== undefined && sameFinding(a, b)) {
        parent[find(parent, i)] = find(parent, j);
      }
    }
  }
}

function mergeClusters(rows: readonly FindingRow[]): FindingRow[][] {
  const parent = rows.map((_, i) => i);
  // Bucket by (package, repo): an edge needs both equal, so the pairwise union runs only inside a bucket.
  // Package keys come canonical from normalizePackage (lower-cased except Go module paths); the repo is
  // lower-cased in toRow, so plain string equality is the comparison. The union inside a bucket is still
  // O(n^2), but a bucket is one package in one repo, so it is small in practice.
  const buckets = new Map<string, number[]>();
  rows.forEach((r, i) => {
    const key = `${r.packageKey ?? ""}\u0000${r.effectiveRepoUrn ?? ""}`;
    const list = buckets.get(key) ?? [];
    list.push(i);
    buckets.set(key, list);
  });
  for (const idx of buckets.values()) unionBucket(rows, parent, idx);
  const clusters = new Map<number, FindingRow[]>();
  rows.forEach((r, i) => {
    const root = find(parent, i);
    const list = clusters.get(root) ?? [];
    list.push(r);
    clusters.set(root, list);
  });
  return [...clusters.values()];
}

const cmp = compareCodeUnits;

function buildGroup(groupKey: string, rows: readonly FindingRow[]): FindingGroup {
  const members = [...rows].sort((a, b) => cmp(a.source, b.source) || cmp(a.itemId, b.itemId));
  let severity: FindingSeverity = "info";
  for (const m of members)
    if (SEVERITY_RANK[m.severity] > SEVERITY_RANK[severity]) severity = m.severity;
  return {
    groupKey,
    members,
    sources: [...new Set(members.map((m) => m.source))].sort(cmp),
    severity,
    firstSeen: Math.min(...members.map((m) => m.firstSeen)),
    // Members of a dedupe-keyed group may differ in repo: the lowest non-null one, independent of row order.
    effectiveRepoUrn:
      members
        .map((m) => m.effectiveRepoUrn)
        .filter((u): u is string => u !== null)
        .sort(cmp)[0] ?? null,
  };
}

// The key is stable only while the open member set is: a resolved lowest-CVE member, or a new lower CVE,
// changes it.
function vulnKey(cluster: readonly FindingRow[]): string {
  const all = [...new Set(cluster.flatMap((r) => r.advisoryIds))].sort(cmp);
  const lowest = all.find((a) => a.startsWith("CVE-")) ?? all[0] ?? "";
  const first = cluster[0];
  return `${lowest}|${first?.packageKey ?? ""}|${first?.effectiveRepoUrn ?? ""}`;
}

export function listFindingGroups(
  db: Database,
  opts: {
    readonly projectRepos: Readonly<Record<string, string>>;
    readonly repoUrns?: readonly string[];
    readonly includeSuppressed?: boolean;
  },
): readonly FindingGroup[] {
  const statuses = opts.includeSuppressed === true ? ["open", "suppressed"] : ["open"];
  const dbRows = db
    .query(
      `SELECT * FROM security_finding WHERE status IN (${statuses.map(() => "?").join(",")}) ORDER BY item_id`,
    )
    .all(...statuses) as DbRow[];
  const advisories = loadAdvisories(
    db,
    dbRows.map((r) => r.item_id),
  );
  const wanted =
    opts.repoUrns === undefined ? null : new Set(opts.repoUrns.map((u) => u.toLowerCase()));
  const rows = dbRows
    .map((r) => toRow(r, advisories.get(r.item_id) ?? [], opts.projectRepos))
    .filter(
      (r) => wanted === null || (r.effectiveRepoUrn !== null && wanted.has(r.effectiveRepoUrn)),
    );

  const groups: FindingGroup[] = [];
  const mergeable = rows.filter(isMergeable);
  for (const cluster of mergeClusters(mergeable))
    groups.push(buildGroup(vulnKey(cluster), cluster));

  const byDedupe = new Map<string, FindingRow[]>();
  for (const r of rows) {
    if (isMergeable(r)) continue;
    const key = r.kind === "vuln" || r.kind === "license" ? null : r.dedupeKey;
    if (key === null) {
      groups.push(buildGroup(`item:${r.itemId}`, [r]));
      continue;
    }
    const list = byDedupe.get(key) ?? [];
    list.push(r);
    byDedupe.set(key, list);
  }
  for (const [key, list] of byDedupe) groups.push(buildGroup(key, list));
  return groups.sort((a, b) => cmp(a.groupKey, b.groupKey));
}
