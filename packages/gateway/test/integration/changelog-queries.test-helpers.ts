import type { createMemoryIndexDb } from "../../src/connectors/connector-sync-test-helpers.ts";
import { extractPrMetadataForIndex } from "../../src/connectors/github-sync.ts";
import {
  DEFAULT_DEPLOY_WORKFLOW_PATTERN,
  NO_INCIDENT_BINDINGS,
  type ServiceConfig,
} from "../../src/metrics/dora-config.ts";

export const NOW = 1_800_000_000_000;
export const DAY = 86_400_000;
// ABSOLUTE bounds. `sinceMs` as an agent INPUT is a duration repo-wide; `Window` is not an input.
export const W = { fromMs: NOW - 7 * DAY, toMs: NOW, scope: { kind: "all" as const } };

/**
 * A fully-populated `ServiceConfig` fixture, all fields required per the real type — repo scoped
 * to `github:org/web` and PagerDuty scoped to `PD123` by default so most scoped tests need only
 * override the one field they're exercising.
 */
export function serviceConfig(overrides: Partial<ServiceConfig> = {}): ServiceConfig {
  return {
    serviceId: "web",
    repos: [{ provider: "github", providerId: "org/web" }],
    pagerdutyServices: ["PD123"],
    deployWorkflowPattern: new RegExp(DEFAULT_DEPLOY_WORKFLOW_PATTERN),
    incidentWindowMinutes: 60,
    excludePrLabels: [],
    deployEnvironments: ["prod"],
    severityP1Aliases: [],
    ...NO_INCIDENT_BINDINGS,
    ...overrides,
  };
}

export function scopedWindow(cfg: ServiceConfig): {
  fromMs: number;
  toMs: number;
  scope: { kind: "service"; cfg: ServiceConfig };
} {
  return { fromMs: W.fromMs, toMs: W.toMs, scope: { kind: "service", cfg } };
}

/** Metadata for a merged GitHub PR, built by the real GitHub writer mapper. */
export function mergedGithubMeta(mergedAtMs: number, repo = "org/web"): Record<string, unknown> {
  return extractPrMetadataForIndex(
    repo,
    { number: 1, state: "closed", merged: true, merged_at: new Date(mergedAtMs).toISOString() },
    NOW,
  );
}

export function insertItem(
  db: ReturnType<typeof createMemoryIndexDb>,
  row: {
    id: string;
    service: string;
    type: string;
    title: string;
    modifiedAt: number;
    meta: unknown;
  },
): void {
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, url, modified_at, metadata, synced_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    [
      row.id,
      row.service,
      row.type,
      row.id,
      row.title,
      row.modifiedAt,
      JSON.stringify(row.meta),
      NOW,
    ],
  );
}
