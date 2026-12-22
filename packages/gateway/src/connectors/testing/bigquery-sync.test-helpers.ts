import type { Database } from "bun:sqlite";
import { ProviderRateLimiter } from "../../sync/rate-limiter.ts";
import type { SyncContext } from "../../sync/types.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import type { GcpAuth } from "../_lib/gcp-auth.ts";
import { createStubVault, syncTestContext } from "../connector-sync-test-helpers.ts";

// ─── Fixture helpers ──────────────────────────────────────────────────────────

/** Minimal vault that satisfies loadCreds (gcp connector keys). */
export function gcpVault(credPath: string, projectId: string) {
  return createStubVault({
    "gcp.credentials_json_path": credPath,
    "gcp.project_id": projectId,
  });
}

/** A no-op mintAccessToken that always returns a token. */
export const stubMint = async (_auth: GcpAuth): Promise<string | null> => "test-token";

/** Minimal valid BQ dataset-list response (one dataset). */
export function makeDatasetsResponse(datasetIds: string[], nextPageToken?: string): string {
  return JSON.stringify({
    datasets: datasetIds.map((id) => ({
      datasetReference: { datasetId: id, projectId: "proj" },
    })),
    ...(nextPageToken !== undefined ? { nextPageToken } : {}),
  });
}

/** Minimal valid BQ tables-list response (one or more tables). */
export function makeTablesResponse(
  tableIds: string[],
  datasetId: string,
  nextPageToken?: string,
): string {
  return JSON.stringify({
    tables: tableIds.map((id) => ({
      tableReference: { datasetId, tableId: id, projectId: "proj" },
      type: "TABLE",
    })),
    ...(nextPageToken !== undefined ? { nextPageToken } : {}),
  });
}

/** Minimal valid BQ table-detail response (for resolveTableSource). */
export function makeTableDetailResponse(datasetId: string, tableId: string): string {
  return JSON.stringify({
    tableReference: { datasetId, tableId, projectId: "proj" },
    type: "TABLE",
    numRows: "100",
    numBytes: "1024",
    creationTime: "1700000000000",
    schema: {
      fields: [
        { name: "id", type: "INTEGER" },
        { name: "name", type: "STRING" },
      ],
    },
  });
}

/**
 * Build a SyncContext whose ProviderRateLimiter has a very high burst size for bigquery
 * so that tests issuing 100+ requests don't block on token-bucket waits.
 */
export function unlimitedSyncTestContext(db: Database, vault: NimbusVault): SyncContext {
  return {
    ...syncTestContext(db, vault, "bigquery"),
    rateLimiter: new ProviderRateLimiter({
      bigquery: { requestsPerMinute: 1_000_000, burstSize: 100_000 },
      gcp: { requestsPerMinute: 1_000_000, burstSize: 100_000 },
    }),
  };
}
