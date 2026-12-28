import type { SyncContext } from "../../../sync/types.ts";
import { asRecord, stringField } from "../../unknown-record.ts";
import { throwForGitlabStatus } from "./api-response.ts";

// GitLab allows 255 characters for each part of a path, and groups nest: only an absurd length is refused.
const PROJECT_PATH_RE = /^[\w./-]{1,2000}$/;
const ALL_DOTS_RE = /^\.+$/;

/** Whether `path` can be a project's `path_with_namespace`: it becomes part of ids and addresses. */
export function isGitlabProjectPath(path: string): boolean {
  return PROJECT_PATH_RE.test(path) && !ALL_DOTS_RE.test(path);
}

/** Project id to `path_with_namespace`; null for a project the token cannot read (any more). */
export type GitlabProjectPaths = Map<number, string | null>;

/**
 * Looks up the path of every project in `ids` that `known` does not hold yet, one `GET /projects/:id` each.
 * A GitLab event carries only `project_id`, while every row is keyed by the project's path. A 403 or 404 is
 * remembered as null (a deleted project, or one the owner left); any other failure throws, so the sync's
 * cursor does not pass events it could not place. Returns the bytes read.
 */
export async function loadGitlabProjectPaths(
  ctx: SyncContext,
  pat: string,
  apiBase: string,
  ids: ReadonlySet<number>,
  known: GitlabProjectPaths,
): Promise<number> {
  let bytes = 0;
  for (const id of ids) {
    if (known.has(id)) continue;
    await ctx.rateLimiter.acquire("gitlab");
    const res = await fetch(`${apiBase}/projects/${String(id)}`, {
      headers: { "PRIVATE-TOKEN": pat },
    });
    const text = await res.text();
    bytes += text.length;
    if (res.status === 403 || res.status === 404) {
      known.set(id, null);
      continue;
    }
    throwForGitlabStatus(ctx, "GitLab project", res, text);
    known.set(id, projectPathOf(text));
  }
  return bytes;
}

function projectPathOf(text: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error("GitLab project: invalid JSON");
  }
  const rec = asRecord(parsed);
  const path = rec === undefined ? undefined : stringField(rec, "path_with_namespace");
  return path !== undefined && isGitlabProjectPath(path) ? path : null;
}
