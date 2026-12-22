import {
  type ConnectorSyncFixture,
  createConnectorSyncFixture,
} from "../../helpers/connector-sync-harness.ts";

export const ENSURE_MCP = { ensureSentryMcpRunning: async (): Promise<void> => {} };
export const CURSOR_PREFIX = "nimbus-sentry2:";

export const PROJECTS_DEFAULT_RE =
  /^https:\/\/sentry\.io\/api\/0\/organizations\/test-org\/projects\/$/;
// No host anchor: matches the issue pass URL under both the default sentry.io
// host and the custom-base tests below.
export const ISSUES_RE = /\/organizations\/test-org\/issues\/\?[^#]*$/;

export function encodeCursor(payload: unknown): string {
  return CURSOR_PREFIX + Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export async function withIsolatedFixture(
  fn: (fixture: ConnectorSyncFixture) => Promise<void>,
): Promise<void> {
  const isolated = createConnectorSyncFixture();
  isolated.fetchMock.install();
  try {
    await fn(isolated);
  } finally {
    isolated.cleanup();
  }
}

export const ISSUES_PAGE1_RE = /\/organizations\/test-org\/issues\/\?(?!.*cursor=)/;
export const ISSUES_PAGE2_RE = /\/organizations\/test-org\/issues\/\?.*cursor=C2/;
export const CURSOR_V2_PREFIX = "nimbus-sentry2:";

export function sentryIssue(id: string, lastSeen: string): Record<string, unknown> {
  return {
    id,
    title: `Issue ${id}`,
    culprit: "app/x.ts in run",
    permalink: `https://acme.sentry.io/issues/${id}/`,
    status: "resolved",
    level: "error",
    lastSeen,
    firstSeen: "2026-07-01T00:00:00.000Z",
    project: { slug: "web" },
    metadata: { value: `boom ${id}` },
    assignedTo: null,
  };
}
