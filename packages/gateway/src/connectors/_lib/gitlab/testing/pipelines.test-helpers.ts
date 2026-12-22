import type { createMemoryIndexDb } from "../../../connector-sync-test-helpers.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export const API_BASE = "https://gitlab.example.com/api/v4";
export const WEB_ORIGIN = "https://gitlab.example.com";
export const PAT = "glpat-test";

/**
 * Seed a gitlab item row directly into the DB so that
 * listGitlabProjectsFromIndex can discover it.
 */
export function seedGitlabProject(
  db: ReturnType<typeof createMemoryIndexDb>,
  project: string,
  externalId = `${project}#mr-1`,
): void {
  const now = Date.now();
  db.run(
    `INSERT OR REPLACE INTO item
       (id, service, type, external_id, title, body_preview, url, canonical_url,
        modified_at, author_id, metadata, synced_at, pinned)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      `gitlab:${externalId}`,
      "gitlab",
      "mr",
      externalId,
      "title",
      "",
      null,
      null,
      now,
      null,
      JSON.stringify({ project }),
      now,
      0,
    ],
  );
}

/** Build a minimal pipeline object */
export function makePipeline(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const nowIso = new Date(Date.now() - 1000).toISOString();
  return {
    id: 1001,
    status: "success",
    ref: "main",
    sha: "abc123",
    web_url: `${WEB_ORIGIN}/group/proj/-/pipelines/1001`,
    created_at: nowIso,
    duration: 42,
    ...overrides,
  };
}
