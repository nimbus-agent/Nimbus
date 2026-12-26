import { Database } from "bun:sqlite";
import { githubActionsRunMetadata } from "../../connectors/github-actions-sync.ts";
import { extractPrMetadataForIndex } from "../../connectors/github-sync.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { NO_INCIDENT_BINDINGS, type ServiceConfig } from "../dora-config.ts";

/** The real schema: a hand-written copy drifts from the columns the calculators read. */
export function freshDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return db;
}

// ---------------------------------------------------------------------------
// Base config helpers
// ---------------------------------------------------------------------------
export const NOW = Date.now();
export const ONE_DAY = 86_400_000;
export const SINCE = 30 * ONE_DAY; // 30-day window

export function baseConfig(overrides?: Partial<ServiceConfig>): ServiceConfig {
  return {
    serviceId: "svc-test",
    repos: [{ provider: "github", providerId: "org/repo" }],
    pagerdutyServices: ["pd-svc-1"],
    deployWorkflowPattern: /^Deploy/,
    incidentWindowMinutes: 60,
    excludePrLabels: ["revert"],
    deployEnvironments: ["prod"],
    severityP1Aliases: ["P1"],
    ...NO_INCIDENT_BINDINGS,
    ...overrides,
  };
}

/** One test file's own state. Call it once, at the top of the file. */
export function setupDoraTests() {
  // ---------------------------------------------------------------------------
  // DB seeding helpers
  // ---------------------------------------------------------------------------
  let itemSeq = 0;

  function resetSeq() {
    itemSeq = 0;
  }

  function insertItem(
    db: Database,
    service: string,
    type: string,
    title: string,
    modifiedAt: number,
    metadata: Record<string, unknown> | null,
    syncedAt?: number,
  ): string {
    itemSeq += 1;
    const id = `item-${itemSeq}`;
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        service,
        type,
        `ext-${itemSeq}`,
        title,
        modifiedAt,
        metadata !== null ? JSON.stringify(metadata) : null,
        syncedAt ?? modifiedAt,
      ],
    );
    return id;
  }

  function insertCiRun(
    db: Database,
    service: string,
    title: string,
    modifiedAt: number,
    repo: string,
    headSha?: string,
  ): string {
    // Metadata comes from the REAL writer mapper, so a reader that drifts from the contract fails here.
    return insertItem(
      db,
      service,
      "ci_run",
      title,
      modifiedAt,
      githubActionsRunMetadata(
        repo,
        {
          id: itemSeq + 1,
          name: title,
          status: "completed",
          conclusion: "success",
          head_branch: "main",
          ...(headSha === undefined ? {} : { head_sha: headSha }),
        },
        modifiedAt,
      ),
    );
  }

  function insertIncident(
    db: Database,
    pdServiceId: string,
    modifiedAt: number,
    openedAtMs?: number,
    synced?: number,
  ): string {
    return insertItem(
      db,
      "pagerduty",
      "incident",
      "Incident",
      modifiedAt,
      {
        status: "resolved",
        pagerduty_service_id: pdServiceId,
        opened_at_ms: openedAtMs ?? modifiedAt - 600_000, // 10 min TTR
        resolved_at_ms: modifiedAt,
      },
      synced ?? modifiedAt,
    );
  }

  function insertPr(
    db: Database,
    service: string,
    modifiedAt: number,
    meta: Record<string, unknown>,
  ): string {
    // `meta` keeps the old terse shape (merged, merged_at in ms, merge_commit_sha, labels); the row's
    // metadata is what the real GitHub PR mapper produces from the equivalent API payload.
    const mergedAt = meta["merged_at"];
    const sha = meta["merge_commit_sha"];
    const apiPr: Record<string, unknown> = {
      number: itemSeq + 1,
      state: meta["merged"] === true ? "closed" : "open",
      merged: meta["merged"] === true,
      labels: meta["labels"],
      ...(typeof mergedAt === "number" ? { merged_at: new Date(mergedAt).toISOString() } : {}),
      ...(typeof sha === "string" ? { merge_commit_sha: sha } : {}),
    };
    return insertItem(
      db,
      service,
      "pr",
      "PR",
      modifiedAt,
      extractPrMetadataForIndex("org/repo", apiPr, modifiedAt),
    );
  }

  return {
    get itemSeq() {
      return itemSeq;
    },
    set itemSeq(value: typeof itemSeq) {
      itemSeq = value;
    },
    resetSeq,
    insertItem,
    insertCiRun,
    insertIncident,
    insertPr,
  };
}
