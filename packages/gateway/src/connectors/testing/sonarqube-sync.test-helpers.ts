import { createStubVault } from "../connector-sync-test-helpers.ts";
import { createSonarqubeSyncable } from "../sonarqube-sync.ts";

// ──────────────────────────────────────────────────────────
// Response-builder helpers
// ──────────────────────────────────────────────────────────

export function makeComponentsResponse(keys: string[]): string {
  return JSON.stringify({
    components: keys.map((k) => ({ key: k, name: k })),
  });
}

export function makeIssuesResponse(issues: unknown[], total?: number): string {
  return JSON.stringify({
    issues,
    paging: { total: total ?? issues.length, pageIndex: 1, pageSize: 100 },
  });
}

/** Minimal valid SonarQube issue fixture */
export const FULL_ISSUE = {
  key: "AXZ-001",
  message: "Null pointer dereference",
  rule: "java:S2259",
  component: "my-project:src/main/Main.java",
  project: "my-project",
  severity: "CRITICAL",
  type: "BUG",
  status: "OPEN",
  creationDate: "2026-04-01T10:00:00+0000",
  updateDate: "2026-04-02T12:00:00+0000",
  tags: ["null-pointer"],
  effort: "5min",
  debt: "5min",
  author: "dev@example.com",
  line: 42,
};

// ──────────────────────────────────────────────────────────
// Factory shorthand
// ──────────────────────────────────────────────────────────

export function makeSyncable() {
  return createSonarqubeSyncable({ ensureSonarqubeMcpRunning: async () => {} });
}

// ──────────────────────────────────────────────────────────
// Vault key references
// ──────────────────────────────────────────────────────────

export const VAULT_WITH_TOKEN = createStubVault({
  "sonarqube.token": "sqp_test_token",
  "sonarqube.url": null,
  "sonarqube.organization": null,
});
