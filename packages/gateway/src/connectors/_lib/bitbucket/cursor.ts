/**
 * The review pass's own fields in the Bitbucket sync cursor (`bitbucket-sync.ts` owns the rest). All are
 * optional, so a cursor written before the pass decodes unchanged.
 */

export const BITBUCKET_OPEN_PR_LIMIT = 20;
export const BITBUCKET_MAX_WORKSPACES = 50;
/**
 * Workspaces the pass lists per run. Discovery resumes from the cursor's `workspaceOffset`, so a burst of 5 tokens
 * still leaves some for pull requests however many workspaces the owner has.
 */
export const BITBUCKET_WORKSPACES_PER_PASS = 2;

export type BitbucketOpenPr = {
  /** `workspace/slug`. */
  readonly repo: string;
  readonly id: number;
  readonly updatedAtMs: number;
  /** When every fetch for it last completed (`reviewPassOrder`); null = never. */
  readonly fetchedAtMs: number | null;
};

export type BitbucketReviewCursor = {
  /** The pass's own last attempt (epoch ms); absent until it first ran. */
  reviewsAt?: number;
  /** The owner's account `uuid` from `GET /user`, cached so the request is made once. */
  ownerUuid?: string;
  /** The workspaces seen in the synced repo list; the connector keeps no list of its own. */
  workspaces?: string[];
  /** The owner's open pull requests the pass works on, each with its `fetchedAtMs`. */
  openPrs?: BitbucketOpenPr[];
  /**
   * Where the next pass's workspace listing starts, an index into the sorted workspaces (taken modulo their
   * count); absent in a cursor written before discovery was resumable, which then starts at the first.
   */
  workspaceOffset?: number;
};

const REPO_RE = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const WORKSPACE_RE = /^[\w.-]{1,100}$/;
const UUID_RE = /^\{?[\w-]{1,64}\}?$/;

/** Cursor form of the open set: `[repo, id, updatedAtMs, fetchedAtMs]` tuples. */
function encodeOpenPrs(
  prs: readonly BitbucketOpenPr[],
): Array<[string, number, number, number | null]> {
  return prs.map((p) => [p.repo, p.id, p.updatedAtMs, p.fetchedAtMs]);
}

/** Malformed tuples are dropped; a missing `fetchedAtMs` reads as never fetched. */
function decodeOpenPrs(raw: unknown): BitbucketOpenPr[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: BitbucketOpenPr[] = [];
  for (const t of raw) {
    if (!Array.isArray(t)) continue;
    const [repo, id, updatedAtMs, fetchedRaw] = t as unknown[];
    if (typeof repo !== "string" || !REPO_RE.test(repo)) continue;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) continue;
    if (typeof updatedAtMs !== "number" || !Number.isFinite(updatedAtMs)) continue;
    const fetchedAtMs =
      typeof fetchedRaw === "number" && Number.isFinite(fetchedRaw) ? fetchedRaw : null;
    out.push({ repo, id, updatedAtMs, fetchedAtMs });
  }
  return out.slice(0, BITBUCKET_OPEN_PR_LIMIT);
}

export function decodeBitbucketReviewCursor(rec: Record<string, unknown>): BitbucketReviewCursor {
  const out: BitbucketReviewCursor = {};
  const at = rec["reviewsAt"];
  if (typeof at === "number" && Number.isFinite(at)) out.reviewsAt = at;
  const uuid = rec["ownerUuid"];
  if (typeof uuid === "string" && UUID_RE.test(uuid)) out.ownerUuid = uuid;
  const ws = rec["workspaces"];
  if (Array.isArray(ws)) {
    out.workspaces = ws
      .filter((w): w is string => typeof w === "string" && WORKSPACE_RE.test(w))
      .slice(0, BITBUCKET_MAX_WORKSPACES);
  }
  const open = decodeOpenPrs(rec["openPrs"]);
  if (open !== undefined) out.openPrs = open;
  const offset = rec["workspaceOffset"];
  if (typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0) {
    out.workspaceOffset = offset;
  }
  return out;
}

/** The fields to merge into the encoded cursor; absent ones stay absent. */
export function encodeBitbucketReviewCursor(c: BitbucketReviewCursor): Record<string, unknown> {
  return {
    ...(c.reviewsAt === undefined ? {} : { reviewsAt: c.reviewsAt }),
    ...(c.ownerUuid === undefined ? {} : { ownerUuid: c.ownerUuid }),
    ...(c.workspaces === undefined || c.workspaces.length === 0
      ? {}
      : { workspaces: c.workspaces.slice(0, BITBUCKET_MAX_WORKSPACES) }),
    ...(c.openPrs === undefined ? {} : { openPrs: encodeOpenPrs(c.openPrs) }),
    ...(c.workspaceOffset === undefined ? {} : { workspaceOffset: c.workspaceOffset }),
  };
}
