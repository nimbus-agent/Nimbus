import { Database } from "bun:sqlite";
import { githubActionsRunMetadata } from "../../connectors/github-actions-sync.ts";
import { NO_INCIDENT_BINDINGS, type ServiceConfig } from "../../metrics/dora-config.ts";

// ---------------------------------------------------------------------------
// Minimal schema — only the `item` table referenced by preflight.ts
// ---------------------------------------------------------------------------
const MINIMAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS item (
  id           TEXT PRIMARY KEY,
  service      TEXT NOT NULL,
  type         TEXT NOT NULL,
  external_id  TEXT NOT NULL,
  title        TEXT NOT NULL,
  body_preview TEXT,
  modified_at  INTEGER NOT NULL,
  author_id    TEXT,
  url          TEXT,
  metadata     TEXT,
  synced_at    INTEGER NOT NULL,
  pinned       INTEGER NOT NULL DEFAULT 0,
  UNIQUE(service, external_id)
);
`;

export function freshDb(): Database {
  const db = new Database(":memory:");
  db.exec(MINIMAL_SCHEMA);
  return db;
}

export const NOW = Date.now();
export const ONE_HOUR = 3_600_000;

export type GhRun = {
  readonly id: number;
  readonly name: string;
  readonly conclusion: string;
  readonly branch: string;
  readonly createdAt: number;
  readonly repo?: string;
  readonly title?: string;
  readonly extra?: Record<string, unknown>;
};

export function baseConfig(overrides?: Partial<ServiceConfig>): ServiceConfig {
  return {
    serviceId: "svc-test",
    repos: [{ provider: "github", providerId: "org/repo" }],
    pagerdutyServices: ["pd-svc-1"],
    deployWorkflowPattern: /^Deploy/,
    incidentWindowMinutes: 60,
    excludePrLabels: ["revert"],
    deployEnvironments: ["prod"],
    severityP1Aliases: [],
    ...NO_INCIDENT_BINDINGS,
    ...overrides,
  };
}

/** One test file's own state. Call it once, at the top of the file. */
export function setupPreflightTests() {
  let itemSeq = 0;

  function resetSeq(): void {
    itemSeq = 0;
  }

  function insertItem(
    db: Database,
    service: string,
    type: string,
    title: string,
    modifiedAt: number,
    metadata: Record<string, unknown> | null,
    url?: string | null,
  ): string {
    itemSeq += 1;
    const id = `item-${itemSeq}`;
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at, url)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        service,
        type,
        `ext-${itemSeq}`,
        title,
        modifiedAt,
        metadata !== null ? JSON.stringify(metadata) : null,
        modifiedAt,
        url ?? null,
      ],
    );
    return id;
  }

  // Inserts a github_actions ci_run row in the REAL writer's shape: metadata from
  // githubActionsRunMetadata, external_id `${repo}#run-${id}`.
  function insertGhRun(db: Database, r: GhRun): string {
    itemSeq += 1;
    const repo = r.repo ?? "org/repo";
    const id = `item-${itemSeq}`;
    const metadata = {
      ...githubActionsRunMetadata(
        repo,
        {
          id: r.id,
          name: r.name,
          status: "completed",
          conclusion: r.conclusion,
          head_branch: r.branch,
          created_at: new Date(r.createdAt).toISOString(),
        },
        NOW,
      ),
      ...r.extra,
    };
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at, url)
     VALUES (?, 'github_actions', 'ci_run', ?, ?, ?, ?, ?, NULL)`,
      [
        id,
        `${repo}#run-${r.id}`,
        r.title ?? r.name,
        r.createdAt,
        JSON.stringify(metadata),
        r.createdAt,
      ],
    );
    return id;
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
    insertGhRun,
  };
}
