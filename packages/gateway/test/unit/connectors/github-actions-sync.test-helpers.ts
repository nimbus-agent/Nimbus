import type { SyncContext } from "../../../src/sync/types.ts";
import {
  type ConnectorSyncFixture,
  createConnectorSyncFixture,
} from "../../helpers/connector-sync-harness.ts";

export const ENSURE_MCP = { ensureGithubMcpRunning: async (): Promise<void> => {} };
const CURSOR_PREFIX = "nimbus-gha1:";

export const RUNS_URL_ACME_REPO_A =
  /^https:\/\/api\.github\.com\/repos\/acme\/repo-a\/actions\/runs(?:\?.*)?$/;
export const RUNS_URL_ACME_REPO_B =
  /^https:\/\/api\.github\.com\/repos\/acme\/repo-b\/actions\/runs(?:\?.*)?$/;

export function encodeCursor(payload: unknown): string {
  return CURSOR_PREFIX + Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeCursorJson(c: string): unknown {
  return JSON.parse(Buffer.from(c.slice(CURSOR_PREFIX.length), "base64url").toString("utf8"));
}

export function seedGithubRepo(ctx: SyncContext, fullName: string): void {
  const now = Date.now();
  ctx.upsertItem({
    service: "github",
    type: "repository",
    externalId: `repo:${fullName}`,
    title: fullName,
    bodyPreview: "",
    url: `https://github.com/${fullName}`,
    canonicalUrl: null,
    modifiedAt: now,
    authorId: null,
    metadata: { repo: fullName },
    pinned: false,
    syncedAt: now,
  });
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
