import { createDbtSyncable } from "../dbt-sync.ts";

// ─── Fixture helpers ──────────────────────────────────────────────────────────

/** Minimal valid dbt Job object accepted by mapDbtJobToItem */
export function makeJob(id: number, name: string): Record<string, unknown> {
  return {
    id,
    name,
    project_id: 99,
    environment_id: 10,
    dbt_version: "1.6.0",
    state: 1,
    schedule: { cron: "0 * * * *" },
    triggers: { github_webhook: true },
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-04-01T12:00:00.000Z",
    most_recent_run: { status_humanized: "Success", finished_at: "2026-04-01T12:30:00.000Z" },
  };
}

/** Wrap an array of jobs in a dbt Cloud API shape: { data: [...] } */
export function makeJobsResponse(jobs: unknown[]): string {
  return JSON.stringify({ data: jobs });
}

/** Wrap an array of accounts in a dbt Cloud API shape */
export function makeAccountsResponse(accounts: unknown[]): string {
  return JSON.stringify({ data: accounts });
}

export function makeAccount(id: number): Record<string, unknown> {
  return { id };
}

/** Factory shorthand — MCP hook is a no-op for all tests */
export function syncable() {
  return createDbtSyncable({ ensureDbtMcpRunning: async () => {} });
}
