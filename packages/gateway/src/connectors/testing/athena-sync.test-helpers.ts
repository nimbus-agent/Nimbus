import type { AthenaSyncableOptions, RunAwsCli } from "../athena-sync.ts";
import { createStubVault } from "../connector-sync-test-helpers.ts";

// ---------------------------------------------------------------------------
// Vault helpers
// ---------------------------------------------------------------------------

/** AWS vault keys that satisfy awsCredentialsExtra (ak + sk + region). */
export function awsVault(): ReturnType<typeof createStubVault> {
  return createStubVault({
    "aws.access_key_id": "AKIATEST",
    "aws.secret_access_key": "secret",
    "aws.default_region": "us-east-1",
    "aws.profile": null,
  });
}

// ---------------------------------------------------------------------------
// Response shape builders
// ---------------------------------------------------------------------------

export function catalogsPage(names: string[], nextToken?: string): string {
  const body: Record<string, unknown> = {
    DataCatalogsSummary: names.map((n) => ({ CatalogName: n })),
  };
  if (nextToken !== undefined) {
    body["NextToken"] = nextToken;
  }
  return JSON.stringify(body);
}

export function databasesPage(names: string[], nextToken?: string): string {
  const body: Record<string, unknown> = {
    DatabaseList: names.map((n) => ({ Name: n })),
  };
  if (nextToken !== undefined) {
    body["NextToken"] = nextToken;
  }
  return JSON.stringify(body);
}

export function tablesPage(
  names: string[],
  nextToken?: string,
  extra?: Record<string, unknown>,
): string {
  const body: Record<string, unknown> = {
    TableMetadataList: names.map((n) => ({ Name: n, TableType: "EXTERNAL_TABLE", ...extra })),
  };
  if (nextToken !== undefined) {
    body["NextToken"] = nextToken;
  }
  return JSON.stringify(body);
}

// ---------------------------------------------------------------------------
// Options helper
// ---------------------------------------------------------------------------

export function opts(runAwsCli: RunAwsCli): AthenaSyncableOptions {
  return {
    ensureAthenaMcpRunning: async () => {},
    runAwsCli,
  };
}
