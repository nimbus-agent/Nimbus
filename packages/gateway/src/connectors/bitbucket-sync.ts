import { itemPrimaryKey } from "../index/item-store.ts";
import {
  FETCH_ONE_TIMEOUT_MS,
  type FetchOneResult,
  type Syncable,
  type SyncContext,
  type SyncResult,
  syncNoopResult,
} from "../sync/types.ts";
import type { BitbucketReviewCursor } from "./_lib/bitbucket/cursor.ts";
import { bitbucketPrExternalId, upsertFromPullRequest } from "./_lib/bitbucket/pr-upsert.ts";
import { runBitbucketReviewPass } from "./_lib/bitbucket/review-pass.ts";
import { snapshotIntervalMs } from "./_lib/work-snapshot-run.ts";
import { basicAuthHeader } from "./atlassian-api-sync-helpers.ts";
import { readBitbucketCredential } from "./bitbucket-credential.ts";
import { API_ROOT, SERVICE_ID } from "./bitbucket-sync/api.ts";
import { type BitbucketCursorV1, decodeCursor, encodeCursor } from "./bitbucket-sync/cursor.ts";
import {
  type BitbucketTick,
  maxIso,
  noteWorkspace,
  refillPendingRepos,
  resumeActiveRepoPagination,
  scanPendingRepos,
} from "./bitbucket-sync/phases.ts";
import { runBitbucketPrFilePassBestEffort } from "./bitbucket-sync/pr-files.ts";
import { fetchOneRecord } from "./fetch-one-record.ts";
import { numberField } from "./unknown-record.ts";

// Re-exported: the PR metadata contract tests import it from here.
export { bitbucketPrMetadata } from "./_lib/bitbucket/pr-upsert.ts";
export { bitbucketDiffstatHasMore, prDiffstatUrl } from "./bitbucket-sync/pr-files.ts";

/**
 * `https://<host>/<workspace>/<repo>/pull-requests/<n>` — the only shape targeted fetch supports.
 *
 * Anchored at both ends and every quantifier bounded: the caller-supplied URL reaches an API
 * path, so a permissive pattern here is a request-forgery surface, not a convenience.
 */
const BITBUCKET_PR_URL_RE =
  /^https?:\/\/[^/]+\/([\w.-]{1,100})\/([\w.-]{1,100})\/pull-requests\/(\d{1,10})$/;

/** A capture that is entirely dots (`.`, `..`, `...`) is a path-traversal segment, not a name. */
const ALL_DOTS_RE = /^\.+$/;

type ParsedBitbucketPrUrl = {
  readonly workspace: string;
  readonly repoSlug: string;
  readonly num: string;
};

/**
 * Pure, synchronous, NETWORK-FREE parse of a Bitbucket PR URL. Single source of truth for "does
 * this URL match the shape `fetchOne` supports" — reused by `fetchOnePullRequest` (below) AND by
 * `bitbucketFetchOneUrlIsSupported` (the targeted-fetch orchestrator's pre-check,
 * `sync/targeted-fetch.ts`), so the two can never disagree about which URLs are supported.
 */
function parseBitbucketPrUrl(url: string): ParsedBitbucketPrUrl | null {
  const m = BITBUCKET_PR_URL_RE.exec(url);
  if (m === null) {
    return null;
  }
  const workspace = m[1] as string;
  const repoSlug = m[2] as string;
  // `[\w.-]` legally captures `.`/`..`; `encodeURIComponent` does NOT save us here — dot is
  // unreserved, so `encodeURIComponent("..") === ".."` and the traversal survives encoding
  // unchanged. Reject outright rather than sanitize: neither is a real workspace or repo slug.
  if (ALL_DOTS_RE.test(workspace) || ALL_DOTS_RE.test(repoSlug)) {
    return null;
  }
  return { workspace, repoSlug, num: m[3] as string };
}

/**
 * Whether `parseBitbucketPrUrl` accepts `url` — i.e. whether `fetchOne` would make an outbound
 * request for it. `sync/targeted-fetch.ts` calls this BEFORE appending an egress row, so a URL
 * shape `fetchOne` would decline never ledgers an `authorized` row for a call that provably never
 * left the machine (I29 Critical 2).
 */
export function bitbucketFetchOneUrlIsSupported(url: string): boolean {
  return parseBitbucketPrUrl(url) !== null;
}

/**
 * Fetch and index ONE Bitbucket PR by its web URL. See `Syncable.fetchOne` for the contract: no
 * rate-limiter call, no egress append, no host-boundary check — those belong to the orchestrator
 * that calls this. This function's job is parse → call → map → upsert → return.
 */
async function fetchOnePullRequest(ctx: SyncContext, url: string): Promise<FetchOneResult> {
  const parsedUrl = parseBitbucketPrUrl(url);
  if (parsedUrl === null) {
    return { status: "unsupported_url" };
  }
  const { workspace, repoSlug, num: requestedNum } = parsedUrl;
  const cred = await readBitbucketCredential((k) => ctx.getSecret(k));
  if (cred.kind === "none") {
    return { status: "not_found", reason: "no_credential" };
  }
  const repoFull = `${workspace}/${repoSlug}`;
  const detailUrl = `${API_ROOT}/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repoSlug)}/pullrequests/${requestedNum}`;
  const fetched = await fetchOneRecord(() =>
    fetch(detailUrl, {
      headers: {
        Authorization: basicAuthHeader(cred.user, cred.secret),
        Accept: "application/json",
      },
      // Bounds this single-item fetch so `POST /v1/items/fetch` can never hang on a stalled
      // upstream response (see `FETCH_ONE_TIMEOUT_MS`'s doc comment in `sync/types.ts`).
      signal: AbortSignal.timeout(FETCH_ONE_TIMEOUT_MS),
    }),
  );
  if (!fetched.ok) {
    return fetched.miss;
  }
  const pr = fetched.record;
  // The returned itemId MUST reflect the row `upsertFromPullRequest` actually wrote, which keys
  // off the API response's own `id` field (normalized, e.g. `007` -> `7`) — never the raw regex
  // capture from the caller's URL, which can differ from it (leading zeros, etc.).
  const id = numberField(pr, "id");
  if (id === undefined) {
    return { status: "not_found", reason: "upstream_error" };
  }
  upsertFromPullRequest(ctx, repoFull, pr, Date.now(), url);
  return {
    status: "indexed",
    itemId: itemPrimaryKey(SERVICE_ID, bitbucketPrExternalId(repoFull, id)),
  };
}

/** Where a tick starts: the stored cursor, or the initial-depth window when there is none. */
function startingState(prev: BitbucketCursorV1 | null, defaultSince: string): BitbucketCursorV1 {
  return prev === null
    ? {
        since: defaultSince,
        pendingRepos: [],
        reposNext: null,
        activeRepo: null,
        prNext: null,
        repositoryPagesExhausted: false,
      }
    : {
        ...prev,
        repositoryPagesExhausted: prev.repositoryPagesExhausted === true,
      };
}

/**
 * The cursor after all three phases ran: the same watermark while repositories are still waiting,
 * an advanced one once the cycle is complete.
 */
function closingState(
  tick: BitbucketTick,
  syncStartedIso: string,
): { state: BitbucketCursorV1; hasMore: boolean } {
  const { state, maxUpdated } = tick;
  const cycleIncomplete =
    state.pendingRepos.length > 0 || state.reposNext !== null || !state.repositoryPagesExhausted;
  if (cycleIncomplete) {
    return {
      state: {
        since: state.since,
        pendingRepos: state.pendingRepos,
        reposNext: state.reposNext,
        activeRepo: null,
        prNext: null,
        repositoryPagesExhausted: state.repositoryPagesExhausted,
      },
      hasMore: true,
    };
  }
  return {
    state: {
      since: maxIso(state.since, maxUpdated > state.since ? maxUpdated : syncStartedIso),
      pendingRepos: [],
      reposNext: null,
      activeRepo: null,
      prNext: null,
      repositoryPagesExhausted: false,
    },
    hasMore: false,
  };
}

/** The three pagination phases; a repository cut off at the page cap ends the tick early. */
async function runPhases(
  tick: BitbucketTick,
  syncStartedIso: string,
): Promise<{ state: BitbucketCursorV1; hasMore: boolean }> {
  if (await resumeActiveRepoPagination(tick)) {
    return { state: tick.state, hasMore: true };
  }
  await refillPendingRepos(tick);
  if (await scanPendingRepos(tick)) {
    return { state: tick.state, hasMore: true };
  }
  return closingState(tick, syncStartedIso);
}

export type BitbucketSyncableOptions = {
  ensureBitbucketMcpRunning: () => Promise<void>;
  /** `[briefing] snapshot_interval_minutes`, read per sync so an edit applies without a restart. */
  snapshotIntervalMinutes?: () => number;
};

export function createBitbucketSyncable(options: BitbucketSyncableOptions): Syncable {
  const initialSyncDepthDays = 30;
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 60 * 1000,
    initialSyncDepthDays,
    fetchOne: fetchOnePullRequest,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureBitbucketMcpRunning();
      const cred = await readBitbucketCredential((k) => ctx.getSecret(k));
      if (cred.kind === "none") {
        return syncNoopResult(cursor, t0);
      }
      const auth = basicAuthHeader(cred.user, cred.secret);

      const syncStartedIso = new Date().toISOString();
      const prev = decodeCursor(cursor);
      const nowMs = Date.now();
      const defaultSince = new Date(nowMs - initialSyncDepthDays * 86_400_000).toISOString();
      const state = startingState(prev, defaultSince);

      // The review pass's cursor fields, and the workspaces seen so far.
      const review: BitbucketReviewCursor = prev?.review ?? {};
      const tick: BitbucketTick = {
        ctx,
        auth,
        state,
        workspaces: new Set<string>(review.workspaces ?? []),
        upserted: 0,
        bytesTransferred: 0,
        maxUpdated: state.since,
      };
      for (const r of state.pendingRepos) noteWorkspace(tick, r);

      const end = await runPhases(tick, syncStartedIso);

      // The changed-file pass runs on every tick, whichever phase ended it.
      await runBitbucketPrFilePassBestEffort(ctx, auth, Date.now());
      // Last, and isolated inside: an error here ends the review pass only, never this tick.
      const reviewed = await runBitbucketReviewPass(ctx, {
        auth,
        workspaces: [...tick.workspaces],
        stored: { ...review, workspaces: [...tick.workspaces] },
        intervalMs: snapshotIntervalMs(options.snapshotIntervalMinutes?.()),
      });
      return {
        cursor: encodeCursor(end.state, reviewed),
        itemsUpserted: tick.upserted,
        itemsDeleted: 0,
        hasMore: end.hasMore,
        durationMs: Math.round(performance.now() - t0),
        bytesTransferred: tick.bytesTransferred,
      };
    },
  };
}
