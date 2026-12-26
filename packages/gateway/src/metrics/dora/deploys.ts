/** Which indexed rows are a service's production deploys: CI runs and annotated deployments. */

import type { Database } from "bun:sqlite";
import {
  distinctCiServiceColumns,
  type ParsedDoraRepoUrn,
  providerServiceColumns,
  type ServiceConfig,
} from "../dora-config.ts";
import type { AnnotatedDeployRow, CiRunRow } from "./types.ts";

/**
 * Whether an indexed row belongs to a configured repository. The row's own `service` must be one the URN's
 * provider writes: `acme/shop` on GitHub and `acme/shop` on GitLab are two repositories.
 */
export function repoLikeMatchesUrn(
  item: {
    readonly service: string;
    readonly externalId: string;
    readonly metadata: Record<string, unknown> | null;
  },
  urn: ParsedDoraRepoUrn,
): boolean {
  const { metadata, externalId } = item;
  if (metadata === null) return false;
  const { ciServices, prServices } = providerServiceColumns(urn.provider);
  if (!ciServices.includes(item.service) && !prServices.includes(item.service)) return false;
  switch (urn.provider) {
    case "github":
    case "bitbucket":
      // lane-census: scope=ci_run,pr service=github_actions,github,bitbucket
      return metadata["repo"] === urn.providerId;
    case "gitlab":
      // lane-census: scope=ci_run,pr service=gitlab
      return metadata["project"] === urn.providerId || metadata["repo"] === urn.providerId;
    case "jenkins":
      // lane-census: scope=ci_run service=jenkins
      return metadata["jobName"] === urn.providerId;
    case "circleci":
      return externalId.includes(urn.providerId);
  }
}

// lane-census: scope=ci_run
export function selectDeploys(
  db: Database,
  cfg: ServiceConfig,
  nowMs: number,
  sinceMs: number,
): CiRunRow[] {
  const ciServices = distinctCiServiceColumns(cfg.repos);
  if (ciServices.length === 0) return [];
  const placeholders = ciServices.map(() => "?").join(",");
  const rows = db
    .query(
      `SELECT id, service, external_id, title, modified_at, metadata
       FROM item
       WHERE service IN (${placeholders})
         AND type = 'ci_run'
         AND modified_at >= ?
         AND modified_at <= ?`,
    )
    .all(...ciServices, nowMs - sinceMs, nowMs) as CiRunRow[];
  const out: CiRunRow[] = [];
  for (const row of rows) {
    if (!cfg.deployWorkflowPattern.test(row.title)) continue;
    const meta = row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : null;
    if (meta?.["conclusion"] !== "success") continue;
    const item = { service: row.service, externalId: row.external_id, metadata: meta };
    if (!cfg.repos.some((u) => repoLikeMatchesUrn(item, u))) continue;
    out.push(row);
  }
  return out;
}

export function selectAnnotatedDeploys(
  db: Database,
  cfg: ServiceConfig,
  nowMs: number,
  sinceMs: number,
): AnnotatedDeployRow[] {
  if (cfg.deployEnvironments.length === 0) return [];
  const placeholders = cfg.deployEnvironments.map(() => "?").join(",");
  const rows = db
    .query(
      `SELECT i.id AS id, i.modified_at AS modified_at, i.metadata AS metadata
       FROM item i
       JOIN deployment_items d ON d.id = i.id
       WHERE i.type = 'deployment'
         AND d.nimbus_service_id = ?
         AND d.environment IN (${placeholders})
         AND d.conclusion = 'success'
         AND i.modified_at >= ?
         AND i.modified_at <= ?
       ORDER BY i.modified_at ASC`,
    )
    .all(cfg.serviceId, ...cfg.deployEnvironments, nowMs - sinceMs, nowMs) as AnnotatedDeployRow[];
  return rows;
}
