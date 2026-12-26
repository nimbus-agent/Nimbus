import { afterEach, beforeEach } from "bun:test";
import { dbRun } from "../../../src/db/write.ts";
import type { ConnectorSyncFixture } from "../../helpers/connector-sync-harness.ts";
import { createConnectorSyncFixture } from "../../helpers/connector-sync-harness.ts";

export const ENSURE_MCP = { ensureGitlabMcpRunning: async (): Promise<void> => {} };
export const CURSOR_PREFIX = "nimbus-glab1:";
export const EVENTS_RE_DEFAULT = /^https:\/\/gitlab\.com\/api\/v4\/events\?/;
export const PIPELINES_RE_ANY = /\/api\/v4\/projects\/[^/]+\/pipelines\?/;

export function encodeCursor(payload: unknown): string {
  return CURSOR_PREFIX + Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeCursor<T>(cursor: string): T {
  const body = cursor.slice(CURSOR_PREFIX.length);
  return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T;
}

export function seedGitlabIndexProject(fixture: ConnectorSyncFixture, projectPath: string): void {
  const externalId = `${projectPath}!1`;
  const id = `gitlab:${externalId}`;
  const meta = JSON.stringify({ project: projectPath, iid: 1, action: "opened" });
  dbRun(
    fixture.db,
    `INSERT INTO item (
      id, service, type, external_id, title, body_preview, url, canonical_url,
      modified_at, author_id, metadata, synced_at, pinned
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      "gitlab",
      "pr",
      externalId,
      `seed for ${projectPath}`,
      `seed for ${projectPath}`,
      null,
      null,
      Date.now(),
      null,
      meta,
      Date.now(),
      0,
    ],
  );
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupGitlabSyncTests() {
  let fixture: ConnectorSyncFixture;

  beforeEach(async () => {
    fixture = createConnectorSyncFixture();
    fixture.fetchMock.install();
    // A real event names its project only by id.
    fixture.fetchMock.respond("GET", /\/api\/v4\/projects\/12$/, {
      path_with_namespace: "acme/app",
    });
    await fixture.vault.set("gitlab.pat", "gitlab-stub-pat");
  });

  afterEach(() => {
    fixture.cleanup();
  });

  return {
    get fixture() {
      return fixture;
    },
  };
}
