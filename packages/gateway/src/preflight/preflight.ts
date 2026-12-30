import type { Database } from "bun:sqlite";
import { azureRepoNote, type RepoParts } from "../agents/_lib/azure-gaps.ts";
import type { NimbusPreflightRiskToml } from "../config/preflight-risk-toml.ts";
import { unevaluableCiServices } from "../metrics/ci-evaluability.ts";
import { ciRunHeadSha, repoLikeMatchesUrn } from "../metrics/dora.ts";
import type { ParsedDoraRepoUrn, ServiceConfig } from "../metrics/dora-config.ts";
import {
  distinctCiServiceColumns,
  distinctPrServiceColumns,
  providerServiceColumns,
} from "../metrics/dora-config.ts";
import { computeDeployRisk, type DeployRisk } from "./deploy-risk.ts";

export type PreflightGap =
  | null
  // The service id is not in `[metrics.dora.<id>]` or `[ci.service.<id>]` at all, so no check
  // could run. Distinct from `no_repos`, which means the service EXISTS and has no repos bound
  // — a different, and much more fixable-looking, problem. See F24.
  | "unknown_service"
  | "no_pagerduty_mapping"
  | "no_repos"
  | "unknown_mergeable_state"
  | "pagerduty_urgency_without_priority"
  // A CI provider bound to the service cannot be judged by this check (Jenkins: no branch;
  // CircleCI: no pass/fail; Bitbucket: no writer). Disclosure only; the verdict is unchanged.
  | "ci_not_evaluable";

export type IncidentFinding = {
  readonly id: string;
  readonly title: string;
  readonly status: "triggered" | "acknowledged";
  readonly severity: string;
  readonly opened_at_ms: number;
  readonly pagerduty_service_id: string;
  readonly url: string | null;
};

export type CiFinding = {
  readonly id: string;
  readonly title: string;
  readonly conclusion: "failure" | "cancelled" | "timed_out";
  readonly modified_at_ms: number;
  readonly branch: string;
  readonly head_sha: string | null;
  readonly url: string | null;
};

export type PrFinding = {
  readonly id: string;
  readonly title: string;
  readonly number: number;
  readonly mergeable_state: string;
  readonly modified_at_ms: number;
  readonly url: string | null;
};

export type PreflightCheck<F> = {
  readonly count: number;
  readonly findings: readonly F[];
  readonly gap: PreflightGap;
  /** What the count may miss, in words; the verdict does not depend on it. */
  readonly note?: string;
};

export type DeployPreflightResult = {
  readonly service: string;
  readonly target_ref: string;
  readonly computed_at: string;
  readonly verdict: "ok" | "warn";
  readonly checks: {
    readonly active_p1_incidents: PreflightCheck<IncidentFinding>;
    readonly failing_ci_runs: PreflightCheck<CiFinding>;
    readonly merge_conflicts: PreflightCheck<PrFinding>;
  };
  /**
   * The advisory deploy-risk block (Phase 17). OPTIONAL and additive: a consumer that ignores it
   * sees the same envelope as before. It changes `verdict` only when the owner set
   * `[preflight.risk] fail_at` and the level reached it.
   */
  readonly risk?: DeployRisk;
};

/** What the risk block needs beyond the service's own config; absent = no `risk` member at all. */
export type DeployRiskOptions = {
  readonly configs: ReadonlyMap<string, ServiceConfig>;
  readonly riskConfig: NimbusPreflightRiskToml;
};

const FAILED_CONCLUSIONS = ["failure", "cancelled", "timed_out"] as const;

function repoFilterClause(repos: readonly ParsedDoraRepoUrn[]): {
  clause: string;
  params: string[];
} {
  // Each repository together with its own host's service: the same name on two hosts is two repositories.
  const pairs = repos.flatMap((r) =>
    providerServiceColumns(r.provider).prServices.map((service) => [service, r.providerId]),
  );
  if (pairs.length === 0) return { clause: "1=0", params: [] };
  const one =
    "(service = ? AND ? IN (json_extract(metadata, '$.repo'), json_extract(metadata, '$.project')))";
  return { clause: `(${pairs.map(() => one).join(" OR ")})`, params: pairs.flat() };
}

// lane-census: scope=incident service=pagerduty
function selectActiveP1Incidents(
  db: Database,
  cfg: ServiceConfig,
  maxFindings: number,
): { count: number; findings: IncidentFinding[]; gap: PreflightGap } {
  if (cfg.pagerdutyServices.length === 0) {
    return { count: 0, findings: [], gap: "no_pagerduty_mapping" };
  }
  const severityMatches = Array.from(new Set(["p1", ...cfg.severityP1Aliases]));
  const sevPlaceholders = severityMatches.map(() => "?").join(",");
  const pdPlaceholders = cfg.pagerdutyServices.map(() => "?").join(",");
  const where = `
    service = 'pagerduty'
    AND type = 'incident'
    AND json_extract(metadata, '$.pagerduty_service_id') IN (${pdPlaceholders})
    AND json_extract(metadata, '$.status') IN ('triggered', 'acknowledged')
    AND LOWER(json_extract(metadata, '$.severity')) IN (${sevPlaceholders})
  `;
  const countParams = [...cfg.pagerdutyServices, ...severityMatches];
  const countRow = db
    .query(`SELECT COUNT(*) as c FROM item WHERE ${where}`)
    .get(...countParams) as { c: number };
  const rows = db
    .query(
      `SELECT id, title, url, metadata
       FROM item
       WHERE ${where}
       ORDER BY json_extract(metadata, '$.opened_at_ms') DESC
       LIMIT ?`,
    )
    .all(...countParams, maxFindings) as {
    id: string;
    title: string;
    url: string | null;
    metadata: string;
  }[];
  const findings: IncidentFinding[] = rows.map((r) => {
    const meta = JSON.parse(r.metadata) as Record<string, unknown>;
    return {
      id: r.id,
      title: r.title,
      status: meta["status"] as "triggered" | "acknowledged",
      severity: typeof meta["severity"] === "string" ? meta["severity"] : "P1",
      opened_at_ms: typeof meta["opened_at_ms"] === "number" ? meta["opened_at_ms"] : 0,
      pagerduty_service_id:
        typeof meta["pagerduty_service_id"] === "string" ? meta["pagerduty_service_id"] : "",
      url: r.url,
    };
  });
  let gap: PreflightGap = null;
  if (countRow.c === 0) {
    const probeRow = db
      .query(
        `SELECT COUNT(*) as c FROM item
         WHERE service = 'pagerduty'
           AND type = 'incident'
           AND json_extract(metadata, '$.pagerduty_service_id') IN (${pdPlaceholders})
           AND json_extract(metadata, '$.status') IN ('triggered', 'acknowledged')
           AND json_extract(metadata, '$.urgency') = 'high'
           AND (json_extract(metadata, '$.severity') IS NULL
                OR json_extract(metadata, '$.severity') = '')`,
      )
      .get(...cfg.pagerdutyServices) as { c: number };
    if (probeRow.c > 0) gap = "pagerduty_urgency_without_priority";
  }
  return { count: countRow.c, findings, gap };
}

// lane-census: scope=ci_run
function selectFailingCiRuns(
  db: Database,
  cfg: ServiceConfig,
  targetRef: string,
  maxFindings: number,
): { count: number; findings: CiFinding[]; gap: PreflightGap } {
  const ciServices = distinctCiServiceColumns(cfg.repos);
  if (ciServices.length === 0) {
    return { count: 0, findings: [], gap: "no_repos" };
  }
  const servicePlaceholders = ciServices.map(() => "?").join(",");
  const conclusionPlaceholders = FAILED_CONCLUSIONS.map(() => "?").join(",");
  const sql = `
    WITH ranked AS (
      SELECT
        id, service, external_id, title, url, modified_at, metadata,
        ROW_NUMBER() OVER (
          PARTITION BY service,
            LOWER(COALESCE(json_extract(metadata, '$.repo'), '')),
            COALESCE(json_extract(metadata, '$.ado_pipeline'), json_extract(metadata, '$.workflow_name'), '')
          ORDER BY modified_at DESC
        ) AS rn
      FROM item
      WHERE service IN (${servicePlaceholders})
        AND type = 'ci_run'
        AND json_valid(metadata)
        AND json_extract(metadata, '$.branch') = ?
    )
    SELECT id, service, external_id, title, url, modified_at, metadata FROM ranked
     WHERE rn = 1
       AND json_extract(metadata, '$.conclusion') IN (${conclusionPlaceholders})
  `;
  const params = [...ciServices, targetRef, ...FAILED_CONCLUSIONS];
  const rows = db.query(sql).all(...params) as {
    id: string;
    service: string;
    external_id: string;
    title: string;
    url: string | null;
    modified_at: number;
    metadata: string;
  }[];
  // Scope to THIS service's repos with the same URN matching DORA uses, so a repo that merely
  // shares the CI service and a branch name cannot fail this service's deploy gate.
  const allLatest = rows.filter((r) => {
    const meta = JSON.parse(r.metadata) as Record<string, unknown>;
    const item = { service: r.service, externalId: r.external_id, metadata: meta };
    return cfg.repos.some((u) => repoLikeMatchesUrn(item, u));
  });
  const count = allLatest.length;
  const findings: CiFinding[] = allLatest
    .slice()
    .sort((a, b) => b.modified_at - a.modified_at)
    .slice(0, maxFindings)
    .map((r) => {
      const meta = JSON.parse(r.metadata) as Record<string, unknown>;
      return {
        id: r.id,
        title: r.title,
        conclusion: meta["conclusion"] as "failure" | "cancelled" | "timed_out",
        modified_at_ms: r.modified_at,
        branch: typeof meta["branch"] === "string" ? meta["branch"] : targetRef,
        head_sha: ciRunHeadSha(meta),
        url: r.url,
      };
    });
  // A bound provider this check cannot judge is DISCLOSED, never silently read as clean. It does
  // not change the verdict (a user decision): the gap rides beside any real findings.
  const gap: PreflightGap =
    unevaluableCiServices(cfg.repos, "preflight_failing_runs").length > 0
      ? "ci_not_evaluable"
      : null;
  return { count, findings, gap };
}

// lane-census: scope=pr
function selectMergeConflicts(
  db: Database,
  cfg: ServiceConfig,
  maxFindings: number,
): PreflightCheck<PrFinding> {
  const prServices = distinctPrServiceColumns(cfg.repos);
  if (prServices.length === 0) {
    return { count: 0, findings: [], gap: "no_repos" };
  }
  const servicePlaceholders = prServices.map(() => "?").join(",");
  const repoFilter = repoFilterClause(cfg.repos);
  const baseWhere = `
    service IN (${servicePlaceholders})
    AND type = 'pr'
    AND json_extract(metadata, '$.state') = 'open'
    AND ${repoFilter.clause}
  `;
  const countRow = db
    .query(
      `SELECT COUNT(*) as c FROM item
       WHERE ${baseWhere}
         AND json_extract(metadata, '$.mergeable_state') = 'dirty'`,
    )
    .get(...prServices, ...repoFilter.params) as { c: number };
  const nullRow = db
    .query(
      `SELECT COUNT(*) as c FROM item
       WHERE ${baseWhere}
         AND json_extract(metadata, '$.mergeable_state') IS NULL`,
    )
    .get(...prServices, ...repoFilter.params) as { c: number };
  const gap: PreflightGap = nullRow.c > 0 ? "unknown_mergeable_state" : null;
  const rows = db
    .query(
      `SELECT id, title, url, modified_at, metadata FROM item
       WHERE ${baseWhere}
         AND json_extract(metadata, '$.mergeable_state') = 'dirty'
       ORDER BY modified_at DESC
       LIMIT ?`,
    )
    .all(...prServices, ...repoFilter.params, maxFindings) as {
    id: string;
    title: string;
    url: string | null;
    modified_at: number;
    metadata: string;
  }[];
  const findings: PrFinding[] = rows.map((r) => {
    const meta = JSON.parse(r.metadata) as Record<string, unknown>;
    return {
      id: r.id,
      title: r.title,
      number: typeof meta["number"] === "number" ? meta["number"] : 0,
      mergeable_state:
        typeof meta["mergeable_state"] === "string" ? meta["mergeable_state"] : "dirty",
      modified_at_ms: r.modified_at,
      url: r.url,
    };
  });
  return { count: countRow.c, findings, gap };
}

export function computeDeployPreflight(
  db: Database,
  cfg: ServiceConfig,
  targetRef: string,
  nowMs: number,
  maxFindings: number,
  riskOptions?: DeployRiskOptions,
): DeployPreflightResult {
  const incidents = selectActiveP1Incidents(db, cfg, maxFindings);
  const noted = <T extends object>(check: T, parts: RepoParts): T & { note?: string } => {
    const note = azureRepoNote(db, cfg.repos, parts);
    return note === null ? check : { ...check, note };
  };
  const ciRuns = noted(selectFailingCiRuns(db, cfg, targetRef, maxFindings), {
    pullRequests: false,
    builds: true,
  });
  const conflicts = noted(selectMergeConflicts(db, cfg, maxFindings), {
    pullRequests: true,
    builds: false,
  });
  const checksVerdict =
    incidents.count === 0 && ciRuns.count === 0 && conflicts.count === 0 ? "ok" : "warn";
  const risk =
    riskOptions === undefined
      ? undefined
      : computeDeployRisk(
          {
            db,
            cfg,
            configs: riskOptions.configs,
            riskConfig: riskOptions.riskConfig,
            nowMs,
          },
          checksVerdict,
        );
  // Advisory unless the owner opted in: only `fail_at` can turn a clean `ok` into `warn`.
  const verdict = risk?.verdict_escalated === true ? "warn" : checksVerdict;
  return {
    service: cfg.serviceId,
    target_ref: targetRef,
    computed_at: new Date(nowMs).toISOString(),
    verdict,
    checks: {
      active_p1_incidents: incidents,
      failing_ci_runs: ciRuns,
      merge_conflicts: conflicts,
    },
    ...(risk === undefined ? {} : { risk }),
  };
}
