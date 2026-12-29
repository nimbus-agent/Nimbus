import type { CloudwatchSyncableOptions, RunAwsCli } from "../cloudwatch-sync.ts";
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

export function logGroupsPage(
  names: string[],
  nextToken?: string,
  extras?: Record<string, unknown>[],
): string {
  const body: Record<string, unknown> = {
    logGroups: names.map((n, i) => ({
      logGroupName: n,
      arn: `arn:aws:logs:us-east-1:123:log-group:${n}`,
      storedBytes: 1024,
      retentionInDays: 30,
      metricFilterCount: 0,
      creationTime: Date.now() - 7 * 24 * 60 * 60 * 1000,
      ...(extras?.[i] ?? {}),
    })),
  };
  if (nextToken !== undefined) {
    body["nextToken"] = nextToken;
  }
  return JSON.stringify(body);
}

// ---------------------------------------------------------------------------
// Options helper
// ---------------------------------------------------------------------------

/** For the log groups: the account has no alarms. */
export function opts(runAwsCli: RunAwsCli): CloudwatchSyncableOptions {
  return {
    ensureCloudwatchMcpRunning: async () => {},
    runAwsCli: async (ctx, args) =>
      args[0] === "cloudwatch" ? { ok: true, text: "{}" } : runAwsCli(ctx, args),
  };
}
