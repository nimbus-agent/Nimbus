import type { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitlabPipelineMetadata } from "../../../src/connectors/_lib/gitlab/pipelines.ts";
import { githubActionsRunMetadata } from "../../../src/connectors/github-actions-sync.ts";
import { jenkinsBuildMetadata } from "../../../src/connectors/jenkins-sync.ts";
import { CURRENT_SCHEMA_VERSION } from "../../../src/index/local-index.ts";
import { NO_INCIDENT_BINDINGS, type ServiceConfig } from "../../../src/metrics/dora-config.ts";
import { openSeededDbFile } from "../../helpers/migrated-db-seed.ts";

type SeedCiOpts = {
  service: string;
  title: string;
  conclusion: string;
  repo?: string;
  project?: string;
  jobName?: string;
  headSha?: string;
  modifiedAt: number;
  externalId?: string;
};

// Metadata comes from the real writer mapper for each provider, so the reader is exercised over
// rows shaped exactly as the sync writes them. Only a service with no mapper here falls through.
function ciRunMetadata(opts: SeedCiOpts): Record<string, unknown> {
  const failed = opts.conclusion !== "success";
  switch (opts.service) {
    case "github_actions":
      return githubActionsRunMetadata(
        opts.repo ?? "",
        {
          name: opts.title,
          status: "completed",
          conclusion: opts.conclusion,
          head_branch: "main",
          ...(opts.headSha === undefined ? {} : { head_sha: opts.headSha }),
        },
        opts.modifiedAt,
      );
    case "gitlab":
      return gitlabPipelineMetadata(opts.project ?? "", {
        status: failed ? "failed" : "success",
        ref: "main",
        ...(opts.headSha === undefined ? {} : { sha: opts.headSha }),
      });
    case "jenkins":
      return jenkinsBuildMetadata(opts.jobName ?? "", {
        result: failed ? "FAILURE" : "SUCCESS",
        building: false,
      });
    default:
      throw new Error(`no writer mapper for ci_run service ${opts.service}`);
  }
}

export function seedCiRun(db: Database, id: string, opts: SeedCiOpts): void {
  const meta = ciRunMetadata(opts);
  const externalId = opts.externalId ?? id;
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url,
                       modified_at, author_id, metadata, synced_at, pinned)
     VALUES (?, ?, 'ci_run', ?, ?, '', NULL, NULL, ?, NULL, ?, ?, 0)`,
    [
      id,
      opts.service,
      externalId,
      opts.title,
      opts.modifiedAt,
      JSON.stringify(meta),
      opts.modifiedAt,
    ],
  );
}

type SeedIncidentOpts = {
  status: string;
  pagerdutyServiceId: string;
  openedAt: number;
  resolvedAt: number;
};

export function seedIncident(db: Database, id: string, opts: SeedIncidentOpts): void {
  const meta = {
    status: opts.status,
    pagerduty_service_id: opts.pagerdutyServiceId,
    opened_at_ms: opts.openedAt,
    ...(opts.status === "resolved" ? { resolved_at_ms: opts.resolvedAt } : {}),
  };
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url,
                       modified_at, author_id, metadata, synced_at, pinned)
     VALUES (?, 'pagerduty', 'incident', ?, 'Incident', '', NULL, NULL, ?, NULL, ?, ?, 0)`,
    [id, id, opts.resolvedAt, JSON.stringify(meta), opts.resolvedAt],
  );
}

export function cfg(overrides: Partial<ServiceConfig> = {}): ServiceConfig {
  return {
    serviceId: "payment-service",
    repos: [{ provider: "github", providerId: "nimbus-agent/payments" }],
    pagerdutyServices: ["P1"],
    deployWorkflowPattern: /^[Dd]eploy/,
    incidentWindowMinutes: 60,
    excludePrLabels: ["revert"],
    deployEnvironments: ["prod"],
    severityP1Aliases: [],
    ...NO_INCIDENT_BINDINGS,
    ...overrides,
  };
}

export const NOW = 1_700_000_000_000;
export const WINDOW = 7 * 86_400_000;

/** The state and hooks each file's "DORA metrics calculators" block starts with. Call it once, first in the block. */
export function setupDoraMetrics() {
  let dir: string;

  let db: Database;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus-dora-"));
    db = openSeededDbFile(join(dir, "nimbus.db"), CURRENT_SCHEMA_VERSION);
  });

  afterEach(() => {
    db.close();
    try {
      // maxRetries: 0 / retryDelay: 0 — a pinned handle must fail FAST rather than block
      // the hook's timeout budget; a leaked temp dir is the accepted trade-off (#972,
      // #973). Do NOT turn this back into a blocking retry.
      rmSync(dir, { recursive: true, force: true, maxRetries: 0, retryDelay: 0 });
    } catch {
      /* Windows EBUSY — OS cleans temp dir on reboot */
    }
  });

  return {
    get db() {
      return db;
    },
  };
}
