import type { Database } from "bun:sqlite";
import type { GapNote } from "@nimbus-dev/sdk";
import type { FindingSource } from "../../security/findings/normalize.ts";
import { PROJECTED_ITEM_TYPES } from "../../security/findings/projections.ts";
import { serviceFreshness } from "./briefing-sources.ts";
import { detectMissingConnector } from "./gap-notes.ts";

export type SourceCoverage = {
  source: FindingSource;
  connected: boolean;
  lastSyncMs: number | null;
};

/** The scanners that can produce a finding today: the services a projector reads (derived, never listed). */
export function projectedSources(): FindingSource[] {
  return [...new Set(PROJECTED_ITEM_TYPES.map((p) => p.service))] as FindingSource[];
}

export function sourceCoverage(db: Database): SourceCoverage[] {
  const sources = projectedSources();
  return serviceFreshness(db, sources).map((f, i) => ({
    source: sources[i] as FindingSource,
    connected: f.connected,
    lastSyncMs: f.lastSyncMs,
  }));
}

/**
 * Repos of the target that no `security_finding` row (any status) is attributed to. A scanner that found
 * nothing looks the same as no scanner (R2.6); the index cannot tell the two apart.
 */
export function reposWithoutFindings(
  db: Database,
  repos: readonly string[],
  projectRepos: Readonly<Record<string, string>>,
): string[] {
  if (repos.length === 0) return [];
  const rows = db.query("SELECT repo_urn, project_ref FROM security_finding").all() as {
    repo_urn: string | null;
    project_ref: string | null;
  }[];
  const seen = new Set<string>();
  for (const r of rows) {
    const mapped = r.project_ref === null ? undefined : projectRepos[r.project_ref];
    const effective = r.repo_urn ?? mapped;
    if (effective !== undefined) seen.add(effective.toLowerCase());
  }
  return repos.filter((r) => !seen.has(r));
}

function count(db: Database, sql: string): number {
  return (db.query(sql).get() as { n: number }).n;
}

/**
 * Gaps the brief cannot close by itself: rows the backfill could not complete (index-wide), and every
 * scanner that is not connected.
 */
export function coverageGaps(db: Database, coverage: readonly SourceCoverage[]): GapNote[] {
  const gaps: GapNote[] = [];
  for (const c of coverage) {
    const g = c.connected ? null : detectMissingConnector(db, c.source);
    if (g !== null) gaps.push(g);
  }
  const noEcosystem = count(
    db,
    `SELECT COUNT(*) AS n FROM security_finding
      WHERE kind = 'vuln' AND status != 'resolved' AND package LIKE 'unknown:%'`,
  );
  if (noEcosystem > 0) {
    gaps.push({
      category: "missing_entity_type",
      detail: `${String(noEcosystem)} vulnerability finding${noEcosystem === 1 ? "" : "s"} in the index have no package ecosystem, so they may not merge with another scanner's report of the same package.`,
    });
  }
  // json_type on invalid JSON raises, so the guard comes first; a row whose metadata has no `ignored` key
  // was indexed before the sync learned to read it, so its status may be stale.
  const staleSnyk = count(
    db,
    `SELECT COUNT(*) AS n FROM security_finding f JOIN item i ON i.id = f.item_id
      WHERE f.source = 'snyk' AND f.status != 'resolved'
        AND CASE WHEN json_valid(i.metadata) THEN json_type(i.metadata, '$.ignored') END IS NULL`,
  );
  if (staleSnyk > 0) {
    gaps.push({
      category: "missing_entity_type",
      detail: `${String(staleSnyk)} Snyk finding${staleSnyk === 1 ? "" : "s"} were indexed before the sync read the ignored flag, so their open or suppressed status may be stale.`,
      remediation: "Run `nimbus connector sync snyk --full`.",
    });
  }
  return gaps;
}
