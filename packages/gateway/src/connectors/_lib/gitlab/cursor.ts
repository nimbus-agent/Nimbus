import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "../../nimbus-json-cursor.ts";

const CURSOR_PREFIX = "nimbus-glab1:";

/**
 * Version 3: up to version 2 the events feed skipped every event a real GitLab sends (it carries `project_id`,
 * never the project's path) and still moved `after` past them. An older cursor therefore decodes with
 * `after: null`, and the feed is walked again from the initial sync depth; the other passes keep their place.
 */
export type GitlabSyncCursor = {
  v: 3;
  after: string | null;
  page: number;
  pipelines: Record<string, number>;
  /** The review pass's own last attempt (epoch ms); absent until it first ran (`review-pass.ts`). */
  reviewsAt?: number;
  /** The owner's open merge requests the review pass works on, each with its `fetchedAtMs`; absent until listed. */
  openMrs?: GitlabOpenMr[];
};

export type GitlabOpenMr = {
  /** `path_with_namespace`, from the list payload's `references.full`. */
  readonly path: string;
  readonly iid: number;
  readonly updatedAtMs: number;
  /** When every fetch for it last completed (`reviewPassOrder`); null = never. */
  readonly fetchedAtMs: number | null;
};

export const GITLAB_OPEN_MR_LIMIT = 20;

const MR_PATH_RE = /^[\w./-]{1,200}$/;

/** The cursor form: `[path, iid, updatedAtMs, fetchedAtMs]` tuples. */
function encodeOpenMrs(
  mrs: readonly GitlabOpenMr[],
): Array<[string, number, number, number | null]> {
  return mrs.map((m) => [m.path, m.iid, m.updatedAtMs, m.fetchedAtMs]);
}

/** Malformed tuples are dropped; a missing `fetchedAtMs` (an older cursor) reads as never fetched. */
function decodeOpenMrs(raw: unknown): GitlabOpenMr[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: GitlabOpenMr[] = [];
  for (const t of raw) {
    if (!Array.isArray(t)) continue;
    const [path, iid, updatedAtMs, fetchedRaw] = t as unknown[];
    if (typeof path !== "string" || !MR_PATH_RE.test(path)) continue;
    if (typeof iid !== "number" || !Number.isSafeInteger(iid) || iid <= 0) continue;
    if (typeof updatedAtMs !== "number" || !Number.isFinite(updatedAtMs)) continue;
    const fetchedAtMs =
      typeof fetchedRaw === "number" && Number.isFinite(fetchedRaw) ? fetchedRaw : null;
    out.push({ path, iid, updatedAtMs, fetchedAtMs });
  }
  // Room for the open set plus as many that left it and were not read yet (`review-pass.ts`).
  return out.slice(0, 2 * GITLAB_OPEN_MR_LIMIT);
}

function parsePipelineCursorMap(raw: unknown): Record<string, number> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isFinite(v)) {
      out[k] = Math.floor(v);
    }
  }
  return out;
}

export function encodeGitlabCursor(c: GitlabSyncCursor): string {
  const { openMrs, reviewsAt, ...rest } = c;
  return encodeNimbusJsonCursor(CURSOR_PREFIX, {
    ...rest,
    ...(reviewsAt === undefined ? {} : { reviewsAt }),
    ...(openMrs === undefined ? {} : { openMrs: encodeOpenMrs(openMrs) }),
  });
}

export function decodeGitlabCursor(raw: string | null): GitlabSyncCursor | null {
  const rec = decodeNimbusJsonCursorObject(raw, CURSOR_PREFIX);
  if (rec === null) {
    return null;
  }
  const after = rec["after"];
  const page = rec["page"];
  if (typeof after !== "string" || after === "") {
    return null;
  }
  const p = typeof page === "number" && Number.isInteger(page) && page >= 1 ? page : 1;
  const reviewsAt = rec["reviewsAt"];
  const openMrs = decodeOpenMrs(rec["openMrs"]);
  const tail = {
    ...(typeof reviewsAt === "number" && Number.isFinite(reviewsAt) ? { reviewsAt } : {}),
    ...(openMrs === undefined ? {} : { openMrs }),
  };
  const pipelines = parsePipelineCursorMap(rec["pipelines"]);
  if (rec["v"] === 3) return { v: 3, after, page: p, pipelines, ...tail };
  return { v: 3, after: null, page: 1, pipelines, ...tail };
}
