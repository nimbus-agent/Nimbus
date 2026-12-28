import { itemPrimaryKey } from "../../../index/item-key.ts";
import { stripTrailingSlashes } from "../../../string/strip-trailing-slashes.ts";
import type { SyncContext } from "../../../sync/types.ts";
import {
  buildPrMetadata,
  canonicalEpochMs,
  gitlabEventTransition,
  normalizeGitlabMrState,
} from "../../pr-meta.ts";
import { asRecord, numberField, stringField } from "../../unknown-record.ts";
import { throwForGitlabStatus } from "./api-response.ts";
import {
  type GitlabEventsRead,
  gitlabAfterDay,
  laterIso,
  projectIdsOf,
  type SeenGitlabEvents,
  unseenEvents,
  withSeenEvents,
} from "./event-window.ts";
import { type GitlabProjectPaths, loadGitlabProjectPaths } from "./project-path.ts";
import { readStoredMetadata, storedPrFields } from "./stored-pr.ts";

const SERVICE_ID = "gitlab";
const MAX_PAGES_PER_SYNC = 8;

export function webOriginFromApiBase(apiBase: string): string {
  const u = stripTrailingSlashes(apiBase);
  if (u.endsWith("/api/v4")) {
    return u.slice(0, -"/api/v4".length);
  }
  return "https://gitlab.com";
}

export type GitlabEventUpsertFields = {
  ctx: SyncContext;
  pathWithNamespace: string;
  iid: number;
  title: string;
  actionName: string;
  /**
   * The event's own `created_at`, VERBATIM — `undefined` when the event carried none. Never
   * substituted with the sync time: it becomes `opened_at_ms`/`merged_at`, where a guessed value
   * would be a false claim. Only the row's `modifiedAt` falls back to `now`.
   */
  createdAt: string | undefined;
  now: number;
  webOrigin: string;
  authorUsername: string | undefined;
  authorName: string | undefined;
  /**
   * The exact, unencoded browser URL a caller is fetching-one-by, when there is one. When
   * present, used VERBATIM for both `url` and `canonicalUrl`. Absent, both are the browser URL built
   * from the configured web origin and the project path.
   *
   * MUST be sourced from the CALLER's own URL, never from anything the API response says (e.g.
   * GitLab's `web_url` field) — a remote-supplied string can be empty, can legitimately differ
   * from the caller's URL after a redirect (a renamed project's old path still 200s, but with the
   * project's CURRENT `web_url`), or could be used by a compromised/misconfigured GitLab to mint
   * a row at an arbitrary `resolve_key`. The periodic events sync has no caller URL to speak of
   * (it discovers items, it doesn't fetch one by URL), so `webUrl` stays undefined there.
   */
  webUrl?: string;
  /**
   * The MR resource's own fields, present only on the `fetchOne` path (`gitlab-sync.ts`), where
   * the full merge request was fetched. The periodic events path has only the event.
   */
  mr?: {
    readonly state?: string | undefined;
    readonly createdAt?: string | undefined;
    readonly mergedAt?: string | undefined;
    readonly sourceBranch?: string | undefined;
  };
};

/**
 * The `<pathWithNamespace>!<iid>` external-id shape shared by `upsertFromMergeRequestEvent` and
 * `fetchOne` (`gitlab-sync.ts`). Both MUST derive this from the same source so the id `fetchOne`
 * returns can never diverge from the id the row was actually written under.
 */
export function gitlabMrExternalId(pathWithNamespace: string, iid: number): string {
  return `${pathWithNamespace}!${String(iid)}`;
}

/** The `<pathWithNamespace>#<iid>` external-id shape for GitLab issue events. */
function gitlabIssueExternalId(pathWithNamespace: string, iid: number): string {
  return `${pathWithNamespace}#${String(iid)}`;
}

type GitlabItemShape = {
  type: "pr" | "issue";
  externalId: (pathWithNamespace: string, iid: number) => string;
  urlSegment: string;
};

type MrAuthor = { readonly login: string; readonly name?: string | undefined };

function storedAuthor(stored: Record<string, unknown> | null): MrAuthor | undefined {
  if (stored === null) {
    return undefined;
  }
  const login = stored["author_login"];
  if (typeof login !== "string" || login === "") {
    return undefined;
  }
  const name = stored["author_name"];
  return { login, name: typeof name === "string" && name !== "" ? name : undefined };
}

function withAuthor(
  out: Record<string, unknown>,
  author: MrAuthor | undefined,
): Record<string, unknown> {
  if (author === undefined) {
    return out;
  }
  return {
    ...out,
    author_login: author.login,
    ...(author.name === undefined ? {} : { author_name: author.name }),
  };
}

/**
 * The full `pr` metadata for a GitLab MR row. `upsertIndexedItem` REPLACES metadata wholesale, so
 * every canonical key this event does not itself establish is carried from the stored row
 * (`stored`) — otherwise an `approved` event after a merge would erase the merge. An `opened`
 * event's own `created_at` IS the opening time and an `accepted`/`merged` event's IS the merge
 * time (events are fetched `sort=asc`, so a later transition always wins).
 */
export function gitlabMrMetadata(
  f: {
    readonly pathWithNamespace: string;
    readonly iid: number;
    readonly actionName: string;
    readonly eventCreatedAt: string | undefined;
    readonly mr?: GitlabEventUpsertFields["mr"];
    readonly author?: MrAuthor;
  },
  stored: Record<string, unknown> | null,
): Record<string, unknown> {
  const raw = { iid: f.iid, project: f.pathWithNamespace, action: f.actionName };
  const prior = storedPrFields(stored);
  const author = f.author ?? storedAuthor(stored);
  const finish = (out: Record<string, unknown>): Record<string, unknown> => withAuthor(out, author);
  if (f.mr !== undefined) {
    return finish(
      buildPrMetadata(raw, {
        state: normalizeGitlabMrState(f.mr.state) ?? prior.state,
        stateRaw: f.mr.state ?? prior.stateRaw,
        openedAtMs: canonicalEpochMs(f.mr.createdAt) ?? prior.openedAtMs,
        mergedAtMs: canonicalEpochMs(f.mr.mergedAt) ?? prior.mergedAtMs,
        repo: f.pathWithNamespace,
        number: f.iid,
        branch: f.mr.sourceBranch ?? prior.branch,
      }),
    );
  }
  const transition = gitlabEventTransition(f.actionName);
  if (transition === null) {
    return finish(buildPrMetadata(raw, { ...prior, repo: f.pathWithNamespace, number: f.iid }));
  }
  const eventMs = canonicalEpochMs(f.eventCreatedAt);
  return finish(
    buildPrMetadata(raw, {
      state: transition,
      stateRaw: f.actionName,
      openedAtMs: f.actionName === "opened" ? (eventMs ?? prior.openedAtMs) : prior.openedAtMs,
      mergedAtMs: transition === "merged" ? (eventMs ?? prior.mergedAtMs) : undefined,
      repo: f.pathWithNamespace,
      number: f.iid,
      branch: prior.branch,
    }),
  );
}

/**
 * An issue row's metadata. `state` is `open` or `closed`, as on a GitHub issue: what the event moved the issue
 * to, else (a title edit) the stored state. Unknown stays absent.
 */
function gitlabIssueMetadata(
  f: { readonly pathWithNamespace: string; readonly iid: number; readonly actionName: string },
  stored: Record<string, unknown> | null,
): Record<string, unknown> {
  const state = gitlabEventTransition(f.actionName) ?? stored?.["state"];
  return {
    iid: f.iid,
    number: f.iid,
    project: f.pathWithNamespace,
    repo: f.pathWithNamespace,
    action: f.actionName,
    ...(state === "open" || state === "closed" ? { state } : {}),
  };
}

/**
 * The MR author is known only when THIS write describes the MR itself: the `opened` event (its
 * actor opened the MR) or `fetchOne` (the MR resource's own `author`). Every other event actor is
 * whoever approved, merged or commented — never credit them as the author.
 */
function knownMrAuthor(
  f: GitlabEventUpsertFields,
  shape: GitlabItemShape,
): { login: string; name: string | undefined } | undefined {
  if (shape.type !== "pr") return undefined;
  if (f.mr === undefined && f.actionName !== "opened") return undefined;
  if (f.authorUsername === undefined || f.authorUsername === "") return undefined;
  return { login: f.authorUsername, name: f.authorName === "" ? undefined : f.authorName };
}

/** A `pr` row is credited from its carried-forward metadata author; an issue from the event actor. */
function itemAuthor(
  shape: GitlabItemShape,
  meta: Record<string, unknown>,
  f: GitlabEventUpsertFields,
): { login: string | undefined; name: string | undefined } {
  if (shape.type !== "pr") return { login: f.authorUsername, name: f.authorName };
  const login = meta["author_login"];
  const name = meta["author_name"];
  return {
    login: typeof login === "string" ? login : undefined,
    name: typeof name === "string" ? name : undefined,
  };
}

/**
 * Writes the row, and says whether it did. An event older than what the row holds (read again after an upgrade, or
 * a late one) writes nothing: a newer event, or the merge request itself, already said more.
 */
function upsertGitlabEventItem(f: GitlabEventUpsertFields, shape: GitlabItemShape): boolean {
  const { ctx, pathWithNamespace, iid, title, actionName, createdAt, now, webOrigin, webUrl } = f;
  const externalId = shape.externalId(pathWithNamespace, iid);
  const urlPath = `${shape.urlSegment}/${String(iid)}`;
  const itemId = itemPrimaryKey(SERVICE_ID, externalId);
  const modified = createdAt === undefined ? Number.NaN : Date.parse(createdAt);
  if (f.mr === undefined && modified < (ctx.itemSource(itemId)?.modifiedAt ?? 0)) return false;
  const knownAuthor = knownMrAuthor(f, shape);
  const meta: Record<string, unknown> =
    shape.type === "pr"
      ? gitlabMrMetadata(
          {
            pathWithNamespace,
            iid,
            actionName,
            eventCreatedAt: createdAt,
            ...(f.mr === undefined ? {} : { mr: f.mr }),
            ...(knownAuthor === undefined ? {} : { author: knownAuthor }),
          },
          readStoredMetadata(ctx, itemId),
        )
      : gitlabIssueMetadata(
          { pathWithNamespace, iid, actionName },
          readStoredMetadata(ctx, itemId),
        );
  const { login: authorLogin, name: authorDisplay } = itemAuthor(shape, meta, f);
  const authorId =
    authorLogin !== undefined && authorLogin !== ""
      ? ctx.resolvePerson({
          gitlabLogin: authorLogin,
          displayName: authorDisplay ?? authorLogin,
        })
      : null;
  // Never percent-encoded: `resolve_key` is derived from it, and must equal the address a browser shows.
  const browserUrl = webUrl ?? `${webOrigin}/${pathWithNamespace}/-/${urlPath}`;
  ctx.upsertItem({
    service: SERVICE_ID,
    type: shape.type,
    externalId,
    title: title.length > 512 ? title.slice(0, 512) : title,
    bodyPreview: "",
    url: browserUrl,
    canonicalUrl: browserUrl,
    modifiedAt: Number.isFinite(modified) ? modified : now,
    authorId,
    metadata: meta,
    pinned: false,
    syncedAt: now,
  });
  return true;
}

/**
 * Exported so `gitlab-sync.ts`'s `fetchOne` can index a single merge request through the exact
 * same write path the periodic events sync uses — same title clamp, same author resolution, same
 * external-id derivation (`gitlabMrExternalId`).
 */
export function upsertFromMergeRequestEvent(f: GitlabEventUpsertFields): boolean {
  return upsertGitlabEventItem(f, {
    type: "pr",
    externalId: gitlabMrExternalId,
    urlSegment: "merge_requests",
  });
}

function upsertFromIssueEvent(f: GitlabEventUpsertFields): boolean {
  return upsertGitlabEventItem(f, {
    type: "issue",
    externalId: gitlabIssueExternalId,
    urlSegment: "issues",
  });
}

function processEvent(
  ctx: SyncContext,
  ev: Record<string, unknown>,
  now: number,
  webOrigin: string,
  projectPaths: GitlabProjectPaths,
): boolean {
  const targetType = stringField(ev, "target_type");
  const targetIid = numberField(ev, "target_iid");
  const title = stringField(ev, "target_title") ?? "(no title)";
  const actionName = stringField(ev, "action_name") ?? "unknown";
  // No sync-time fallback here: `createdAt` feeds `opened_at_ms`/`merged_at`, and only the row's
  // `modifiedAt` (in `upsertGitlabEventItem`) may fall back to `now`.
  const createdAt = stringField(ev, "created_at");
  const authorUsername = stringField(ev, "author_username");
  const authorName = stringField(asRecord(ev["author"]) ?? {}, "name");
  const pathWithNamespace = projectPaths.get(numberField(ev, "project_id") ?? Number.NaN) ?? null;
  if (pathWithNamespace !== null && targetIid !== undefined) {
    if (targetType === "MergeRequest") {
      return upsertFromMergeRequestEvent({
        ctx,
        pathWithNamespace,
        iid: targetIid,
        title,
        actionName,
        createdAt,
        now,
        webOrigin,
        authorUsername,
        authorName,
      });
    }
    if (targetType === "Issue") {
      return upsertFromIssueEvent({
        ctx,
        pathWithNamespace,
        iid: targetIid,
        title,
        actionName,
        createdAt,
        now,
        webOrigin,
        authorUsername,
        authorName,
      });
    }
  }
  return false;
}

type GitlabFetchedEventsPage = {
  items: unknown[];
  textLength: number;
  res: Response;
};

async function gitlabFetchEventsPage(
  ctx: SyncContext,
  pat: string,
  apiBase: string,
  floorAfter: string,
  page: number,
): Promise<GitlabFetchedEventsPage> {
  await ctx.rateLimiter.acquire("gitlab");
  const u = new URL(`${apiBase}/events`);
  u.searchParams.set("after", gitlabAfterDay(floorAfter));
  u.searchParams.set("sort", "asc");
  u.searchParams.set("per_page", "100");
  u.searchParams.set("page", String(page));
  const res = await fetch(u.toString(), {
    headers: { "PRIVATE-TOKEN": pat },
  });
  const text = await res.text();
  throwForGitlabStatus(ctx, "GitLab events", res, text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error("GitLab events: invalid JSON");
  }
  if (!Array.isArray(parsed)) {
    throw new TypeError("GitLab events: expected array");
  }
  return { items: parsed, textLength: text.length, res };
}

function gitlabApplyEventsPage(
  ctx: SyncContext,
  events: readonly Record<string, unknown>[],
  webOrigin: string,
  newestIso: string,
  projectPaths: GitlabProjectPaths,
): { upsertedDelta: number; newestIso: string } {
  const now = Date.now();
  let nextNewest = newestIso;
  let upsertedDelta = 0;
  for (const ev of events) {
    nextNewest = laterIso(nextNewest, stringField(ev, "created_at"));
    if (processEvent(ctx, ev, now, webOrigin, projectPaths)) {
      upsertedDelta += 1;
    }
  }
  return { upsertedDelta, newestIso: nextNewest };
}

function gitlabShouldContinuePaging(res: Response, page: number): { nextPage: number } | null {
  const nextPageRaw = res.headers.get("x-next-page");
  // An empty page is not the last one: GitLab filters events by visibility after it cuts the pages.
  const np = Number.parseInt(nextPageRaw ?? "", 10);
  if (!Number.isFinite(np) || np <= page) {
    return null;
  }
  return { nextPage: np };
}

export type GitlabEventsPagesResult = {
  itemsUpserted: number;
  bytesTransferred: number;
  hasMore: boolean;
  cursorAfter: string;
  cursorPage: number;
  /** Only with `hasMore`: the newest event read so far, for the run that finishes the walk. */
  cursorNewest?: string;
  seen: SeenGitlabEvents;
  durationMs: number;
};

export async function syncGitlabEventsPages(
  ctx: SyncContext,
  pat: string,
  apiBase: string,
  webOrigin: string,
  {
    floorAfter,
    read = {},
    newest = floorAfter,
  }: {
    readonly floorAfter: string;
    readonly read?: GitlabEventsRead;
    readonly newest?: string | undefined;
  },
  startPage: number,
  t0: number,
): Promise<GitlabEventsPagesResult> {
  let page = startPage;
  let upserted = 0;
  let bytesTransferred = 0;
  let newestIso = newest;
  let seen = read.seen ?? new Map<number, number>();
  const projectPaths: GitlabProjectPaths = new Map();

  for (let pagesThisRun = 0; pagesThisRun < MAX_PAGES_PER_SYNC; pagesThisRun += 1) {
    const fetched = await gitlabFetchEventsPage(ctx, pat, apiBase, floorAfter, page);
    bytesTransferred += fetched.textLength;
    const events = unseenEvents(fetched.items, read);
    const ids = projectIdsOf(events);
    bytesTransferred += await loadGitlabProjectPaths(ctx, pat, apiBase, ids, projectPaths);
    const applied = gitlabApplyEventsPage(ctx, events, webOrigin, newestIso, projectPaths);
    upserted += applied.upsertedDelta;
    newestIso = applied.newestIso;
    seen = withSeenEvents(seen, events, newestIso);

    const cont = gitlabShouldContinuePaging(fetched.res, page);
    if (cont === null) {
      break;
    }
    page = cont.nextPage;
    if (pagesThisRun + 1 >= MAX_PAGES_PER_SYNC) {
      return {
        cursorAfter: floorAfter,
        cursorPage: page,
        cursorNewest: newestIso,
        seen,
        itemsUpserted: upserted,
        bytesTransferred,
        hasMore: true,
        durationMs: Math.round(performance.now() - t0),
      };
    }
  }

  return {
    cursorAfter: newestIso,
    cursorPage: 1,
    seen,
    itemsUpserted: upserted,
    bytesTransferred,
    hasMore: false,
    durationMs: Math.round(performance.now() - t0),
  };
}
