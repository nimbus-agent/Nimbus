import { createSnykSyncable } from "../snyk-sync.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a /v1/orgs JSON response */
export function makeOrgsResponse(orgs: unknown[]): string {
  return JSON.stringify({ orgs });
}

/** Build a /v1/org/:id/projects JSON response */
export function makeProjectsResponse(projects: unknown[]): string {
  return JSON.stringify({ projects });
}

export function makeFactory() {
  return createSnykSyncable({ ensureSnykMcpRunning: async () => {} });
}
