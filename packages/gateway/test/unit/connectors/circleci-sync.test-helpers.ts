import type { SyncContext } from "../../../src/sync/types.ts";

export const ENSURE_MCP = { ensureCircleciMcpRunning: async (): Promise<void> => {} };
const CURSOR_PREFIX = "nimbus-cci1:";

export const PIPELINES_URL_ACME_REPO_A =
  "https://circleci.com/api/v2/project/gh/acme/repo-a/pipeline";
export const PIPELINES_URL_ACME_REPO_B =
  "https://circleci.com/api/v2/project/gh/acme/repo-b/pipeline";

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
