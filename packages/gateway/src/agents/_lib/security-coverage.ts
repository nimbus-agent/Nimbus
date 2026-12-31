import type { Database } from "bun:sqlite";
import type { GapNote } from "@nimbus-dev/sdk";
import { type FindingSource, parseForgeRepoUrn } from "../../security/findings/normalize.ts";
import { PROJECTED_ITEM_TYPES } from "../../security/findings/projections.ts";
import type { ServiceView } from "../../servicecatalog/service-view.ts";
import { type AwsSecuritySetting, awsOffGap, awsRemedy } from "./aws-security-coverage.ts";
import { serviceFreshness } from "./briefing-sources.ts";
import { detectMissingConnector } from "./gap-notes.ts";
import { wholeReadRepos } from "./github-alert-coverage.ts";
import { type HubCoverage, SECURITY_HUB } from "./securityhub-coverage.ts";

const CHUNK = 500;

export type SourceCoverage = {
  source: FindingSource;
  connected: boolean;
  lastSyncMs: number | null;
};

/** The scanners that can produce a finding today: the services a projector reads (derived, never listed). */
export function projectedSources(): FindingSource[] {
  return [...new Set(PROJECTED_ITEM_TYPES.map((p) => p.service))] as FindingSource[];
}

/** `hub` null: this report has nothing to do with Security Hub. */
export function sourceCoverage(db: Database, hub: HubCoverage | null): SourceCoverage[] {
  const sources = projectedSources().filter((s) => s !== "securityhub" || hub !== null);
  return serviceFreshness(db, sources).map((f, i) => ({
    source: sources[i] as FindingSource,
    connected: f.connected,
    lastSyncMs: f.lastSyncMs,
  }));
}

/**
 * Repos of the target that no `security_finding` row (any status) is attributed to. A scanner that found
 * nothing looks the same as no scanner; only of GitHub's own alerts is it known which repos were read.
 */
export function reposWithoutFindings(
  db: Database,
  repos: readonly string[],
  projectRepos: Readonly<Record<string, string>>,
  nowMs?: number,
): string[] {
  if (repos.length === 0) return [];
  const wanted = new Set(repos);
  // Only the target's repos are read: rows filed under them, and rows whose project maps to one.
  const refs = Object.entries(projectRepos)
    .filter(([, urn]) => wanted.has(urn.toLowerCase()))
    .map(([ref]) => ref);
  const seen = new Set<string>();
  const collect = (column: "repo_urn" | "project_ref", values: readonly string[]): void => {
    for (let i = 0; i < values.length; i += CHUNK) {
      const chunk = values.slice(i, i + CHUNK);
      const rows = db
        .query(
          `SELECT repo_urn, project_ref FROM security_finding WHERE ${column} IN (${chunk.map(() => "?").join(",")})`,
        )
        .all(...chunk) as { repo_urn: string | null; project_ref: string | null }[];
      for (const r of rows) {
        const mapped = r.project_ref === null ? undefined : projectRepos[r.project_ref];
        const effective = r.repo_urn ?? mapped;
        if (effective !== undefined) seen.add(effective.toLowerCase());
      }
    }
  };
  collect("repo_urn", repos);
  collect("project_ref", refs);
  const lookedAt = wholeReadRepos(db, nowMs);
  return repos.filter((r) => !seen.has(r) && !lookedAt.has(r));
}

function count(db: Database, sql: string): number {
  return (db.query(sql).get() as { n: number }).n;
}

/** Trivy runs locally with no credential: it is switched on in config, never through `connector auth`. */
function missingScannerGap(db: Database, source: FindingSource): GapNote | null {
  if (source === "securityhub") return null; // `securityHubGaps` says it
  const g = detectMissingConnector(db, source);
  if (g === null) return null;
  if (source === "github_security") {
    return {
      category: g.category,
      detail: "GitHub is not connected, so its own security alerts are not read.",
      remediation: "Run `nimbus connector auth github`.",
    };
  }
  if (source !== "trivy") return g;
  return {
    category: g.category,
    detail: "Service `trivy` is not connected (it runs locally and is off by default).",
    remediation:
      "Set `[trivy] enabled = true` in nimbus.toml, with `trivy` on PATH or `[trivy] binary` set, then restart the gateway (`nimbus stop`, then `nimbus start`): Trivy registers only at startup.",
  };
}

/** Security Hub hangs on AWS's credentials and on its own setting. */
export function securityHubGaps(
  db: Database,
  hub: HubCoverage | null,
  setting: AwsSecuritySetting,
): GapNote[] {
  if (hub === null) return [awsOffGap(db, SECURITY_HUB, setting)].filter((g) => g !== null);
  if (hub.state === "ok" || hub.state === "partly_read" || hub.state === "failing") return [];
  return [
    {
      category: "missing_connector",
      detail: "Security Hub cannot be read.",
      remediation: awsRemedy(db, SECURITY_HUB, setting),
    },
  ];
}

/**
 * Gaps the brief cannot close by itself: rows the backfill could not complete (index-wide), and every
 * scanner that is not connected.
 */
export function coverageGaps(db: Database, coverage: readonly SourceCoverage[]): GapNote[] {
  const gaps: GapNote[] = [];
  for (const c of coverage) {
    const g = c.connected ? null : missingScannerGap(db, c.source);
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
  const noPackage = count(
    db,
    `SELECT COUNT(*) AS n FROM security_finding
      WHERE source = 'github_security' AND kind = 'vuln' AND package IS NULL AND status != 'resolved'`,
  );
  if (noPackage > 0) {
    const [what, have] = noPackage === 1 ? ["vulnerability", "has"] : ["vulnerabilities", "have"];
    gaps.push({
      category: "missing_entity_type",
      detail: `${String(noPackage)} ${what} from GitHub code scanning ${have} no package name, so the same one may also be listed from Dependabot.`,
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

export function isAzureRepoUrn(raw: string): boolean {
  return raw.startsWith("azure_devops:");
}

/** No scanner's finding is matched to a repository of Azure Repos, so the services that have one must say so. */
export function azureRepoGaps(
  views: readonly ServiceView[],
  harden: (s: string) => string,
  collapse: boolean,
): GapNote[] {
  const counted = views
    .map((v) => ({ id: v.id, count: v.repos.filter(isAzureRepoUrn).length }))
    .filter((v) => v.count > 0);
  const total = counted.reduce((sum, v) => sum + v.count, 0);
  const gap = (count: number, whose: (noun: string) => string): GapNote => ({
    category: "missing_relation_emit",
    detail: `${String(count)} ${whose(count === 1 ? "repository" : "repositories")} ${count === 1 ? "is" : "are"} in Azure Repos; scanner findings are not matched to Azure Repos.`,
  });
  if (collapse) return total === 0 ? [] : [gap(total, (noun) => `catalog ${noun}`)];
  return counted.map((v) => gap(v.count, (noun) => `${noun} of \`${harden(v.id)}\``));
}

/**
 * Catalog repos that are not a `<forge>:<owner>/<repo>` are skipped. For a service or team scope each one
 * in scope gets its own gap; for the whole index they collapse into ONE gap, so a bad entry in an
 * unrelated service cannot grow every brief without bound.
 */
export function invalidRepoGaps(
  views: readonly ServiceView[],
  harden: (s: string) => string,
  collapse: boolean,
): GapNote[] {
  const bad = views.flatMap((v) =>
    v.repos
      .filter((r) => parseForgeRepoUrn(r) === null && !isAzureRepoUrn(r))
      .map((r) => ({ id: v.id, repo: r })),
  );
  const first = bad[0];
  if (first === undefined) return [];
  if (collapse) {
    return [
      {
        category: "missing_relation_emit",
        detail: `${String(bad.length)} catalog repo${bad.length === 1 ? "" : "s"} could not be parsed as <forge>:<owner>/<repo> and ${bad.length === 1 ? "is" : "are"} skipped (first: ${harden(first.id)}: ${harden(first.repo)}).`,
      },
    ];
  }
  return bad.map((b) => ({
    category: "missing_relation_emit",
    detail: `Service \`${harden(b.id)}\` lists the repository \`${harden(b.repo)}\`, which is not a <forge>:<owner>/<repo>; its findings cannot be attributed to the service.`,
  }));
}
