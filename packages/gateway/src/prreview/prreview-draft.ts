import type { Database } from "bun:sqlite";

import type { PrereviewBrief, PrereviewTarget } from "../agents/_lib/prreview-types.ts";
import { codeUnitCompare } from "../util/code-unit-compare.ts";
import { briefFrom } from "./prreview-build.ts";
import { repoSpellings } from "./prreview-notes.ts";

/**
 * A pre-review of a LOCAL BRANCH that is not (yet) an indexed pull request: `prreview.run { draft }`. The editor
 * sends what the checkout knows — the forge repository, the changed paths against the base, and optionally the
 * line counts — and the brief runs the same lanes as for an indexed pull request (`briefFrom`): co-change in the
 * repository's merged pull requests and the owner's own past reviews of them. Nothing is written and no model is
 * reached. The draft can only name a repository that already has a pull request in the index; it learns
 * nothing an owner surface could not already read with `items.reviews` and `index.queryItems` (I63).
 */

export const DRAFT_FILES_MAX = 300;
export const DRAFT_FILES_CHARS_MAX = 131_072;
export const DRAFT_PATH_MAX = 1_024;
export const DRAFT_REPO_MAX = 512;
export const DRAFT_TITLE_MAX = 300;
export const DRAFT_TITLE_DEFAULT = "Your branch";
export const REPO_NOT_INDEXED = "ERR_PREREVIEW_REPO_NOT_INDEXED";

const DRAFT_SERVICES = ["github", "gitlab", "bitbucket"] as const;
type DraftService = (typeof DRAFT_SERVICES)[number];

/** Control, format (bidi, zero-width) and line/paragraph separator characters: never in a path, repo or title. */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export type PrereviewDraft = {
  readonly service: DraftService;
  readonly repo: string;
  /** Deduplicated, sorted by code unit. */
  readonly files: readonly string[];
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly title: string;
};

/** A malformed `draft`: the RPC answers `-32602` with this message. */
export class DraftParamError extends Error {
  constructor(message: string) {
    super(`draft.${message}`);
    this.name = "DraftParamError";
  }
}

/** No pull request of the draft's repository is indexed for its service: sync the forge first. */
export class PrereviewRepoNotIndexedError extends Error {
  readonly code = REPO_NOT_INDEXED;
  constructor(service: string) {
    super(
      `${REPO_NOT_INDEXED}: no pull request of that repository is in the local index (run \`nimbus connector sync ${service}\`)`,
    );
    this.name = "PrereviewRepoNotIndexedError";
  }
}

function record(raw: unknown): Record<string, unknown> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new DraftParamError("draft must be an object");
  }
  const o = raw as Record<string, unknown>;
  const known = new Set(["service", "repo", "files", "additions", "deletions", "title"]);
  for (const k of Object.keys(o)) {
    if (!known.has(k)) throw new DraftParamError(`${k}: unknown parameter`);
  }
  return o;
}

function serviceOf(v: unknown): DraftService {
  const s = DRAFT_SERVICES.find((x) => x === v);
  if (s === undefined) throw new DraftParamError("service must be github, gitlab or bitbucket");
  return s;
}

function repoOf(v: unknown): string {
  const ok =
    typeof v === "string" &&
    v.length <= DRAFT_REPO_MAX &&
    !/\s/.test(v) &&
    !INVISIBLE.test(v) &&
    v.split("/").length >= 2 &&
    v.split("/").every((seg) => seg !== "");
  if (!ok) throw new DraftParamError("repo must be the forge's owner/name, as the index stores it");
  return v;
}

function pathOk(p: unknown): p is string {
  return (
    typeof p === "string" &&
    p.length >= 1 &&
    p.length <= DRAFT_PATH_MAX &&
    !p.includes("\\") &&
    !INVISIBLE.test(p) &&
    p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..")
  );
}

function filesOf(v: unknown): string[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > DRAFT_FILES_MAX) {
    throw new DraftParamError(`files must list 1 to ${String(DRAFT_FILES_MAX)} paths`);
  }
  let chars = 0;
  for (const p of v) {
    if (!pathOk(p)) {
      throw new DraftParamError(
        "files: each path must be repo-relative, '/'-separated, with no '.', '..' or empty segment",
      );
    }
    chars += p.length;
  }
  if (chars > DRAFT_FILES_CHARS_MAX) {
    throw new DraftParamError(`files: at most ${String(DRAFT_FILES_CHARS_MAX)} characters in all`);
  }
  return [...new Set(v as string[])].sort(codeUnitCompare);
}

function countOf(v: unknown, key: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
    throw new DraftParamError(`${key} must be a non-negative integer`);
  }
  return v;
}

function sizeOf(o: Record<string, unknown>): {
  additions: number | null;
  deletions: number | null;
} {
  const hasAdd = o["additions"] !== undefined;
  if (hasAdd !== (o["deletions"] !== undefined)) {
    throw new DraftParamError("additions and deletions are sent together or not at all");
  }
  if (!hasAdd) return { additions: null, deletions: null };
  const additions = countOf(o["additions"], "additions");
  const deletions = countOf(o["deletions"], "deletions");
  if (!Number.isSafeInteger(additions + deletions)) {
    throw new DraftParamError("additions and deletions are too large");
  }
  return { additions, deletions };
}

function titleOf(v: unknown): string {
  if (v === undefined) return DRAFT_TITLE_DEFAULT;
  if (typeof v !== "string" || INVISIBLE.test(v) || v.length > DRAFT_TITLE_MAX) {
    throw new DraftParamError(
      `title must be one line of at most ${String(DRAFT_TITLE_MAX)} characters`,
    );
  }
  const t = v.trim();
  return t === "" ? DRAFT_TITLE_DEFAULT : t;
}

/** Validates `prreview.run`'s `draft`; throws {@link DraftParamError}. */
export function parseDraft(raw: unknown): PrereviewDraft {
  const o = record(raw);
  return {
    service: serviceOf(o["service"]),
    repo: repoOf(o["repo"]),
    files: filesOf(o["files"]),
    ...sizeOf(o),
    title: titleOf(o["title"]),
  };
}

/**
 * The brief for a local branch. The repository is matched case-insensitively against the service's indexed pull
 * requests (any state) and shown as most recently stored; none indexed at all throws
 * {@link PrereviewRepoNotIndexedError}, while one with no merged history gets an empty brief, as an indexed
 * pull request would. The draft's file list is complete by construction, so absence is judged.
 */
export function buildDraftPrereviewBrief(
  db: Database,
  draft: PrereviewDraft,
  nowMs: number,
  ownerPersonIds: readonly string[],
): PrereviewBrief {
  const repos = repoSpellings(db, draft.service, draft.repo);
  const shown = repos[0];
  if (shown === undefined) throw new PrereviewRepoNotIndexedError(draft.service);
  const target: PrereviewTarget = {
    itemId: "",
    service: draft.service,
    repo: shown,
    number: null,
    title: draft.title,
    url: null,
    state: null,
    files: draft.files,
    filesCovered: true,
    filesTruncated: false,
    apiFileCount: null,
    draft: true,
  };
  const sizeMeta =
    draft.additions === null ? {} : { additions: draft.additions, deletions: draft.deletions };
  return briefFrom(
    db,
    { target, coverage: { truncated: 0, api_file_count: draft.files.length }, sizeMeta, repos },
    nowMs,
    ownerPersonIds,
  );
}
