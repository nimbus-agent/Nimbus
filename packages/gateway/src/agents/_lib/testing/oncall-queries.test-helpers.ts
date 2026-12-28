import type { Database } from "bun:sqlite";
import { createMemoryIndexDb } from "../../../connectors/connector-sync-test-helpers.ts";

export const NOW = 1_800_000_000_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

/**
 * The REAL migrated schema, never a hand-written `CREATE TABLE item`.
 *
 * Three of these lanes JOIN tables a hand-written `item`-only schema would not have —
 * `graph_entity`/`graph_relation` for assignment, `deployment_items` for the deploy lane, and
 * `item_fts` for chatter — so on a fake schema the "empty index yields nothing" tests would pass
 * as caught SQLite errors and prove nothing. `index health`'s roadmap row records exactly this
 * failure: a query written against the LEGACY `items` table's columns would have thrown at
 * runtime while its unit tests stayed green.
 */
export function db(): Database {
  return createMemoryIndexDb();
}

export function insertItem(
  d: Database,
  row: {
    id: string;
    type: string;
    service?: string;
    title?: string;
    body?: string | null;
    url?: string | null;
    modifiedAt?: number;
    authorId?: string | null;
    meta?: unknown;
  },
): void {
  d.run(
    `INSERT INTO item (id, service, type, external_id, title, body, url, modified_at, author_id, metadata, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.id,
      row.service ?? "pagerduty",
      row.type,
      row.id,
      row.title ?? row.id,
      row.body ?? null,
      row.url ?? null,
      row.modifiedAt ?? NOW - HOUR,
      row.authorId === undefined ? null : row.authorId,
      row.meta === undefined ? null : JSON.stringify(row.meta),
      NOW,
    ],
  );
}

export function insertDeployment(
  d: Database,
  row: {
    id: string;
    serviceId?: string;
    environment?: string;
    sha?: string;
    startedAtMs: number;
    conclusion?: string;
    ciRunExternalId?: string | null;
  },
): void {
  insertItem(d, {
    id: row.id,
    type: "ci_run",
    service: "github_actions",
    title: `Deploy ${row.id}`,
  });
  d.run(
    `INSERT INTO deployment_items
       (id, provider, nimbus_service_id, environment, sha, ref, started_at_ms, finished_at_ms,
        conclusion, workflow_url, ci_run_external_id, created_at)
     VALUES (?, 'github-actions', ?, ?, ?, 'refs/heads/main', ?, ?, ?, NULL, ?, ?)`,
    [
      row.id,
      row.serviceId ?? "checkout",
      row.environment ?? "prod",
      row.sha ?? "sha-default",
      row.startedAtMs,
      row.startedAtMs + 60_000,
      row.conclusion ?? "success",
      row.ciRunExternalId === undefined ? null : row.ciRunExternalId,
      NOW,
    ],
  );
}
