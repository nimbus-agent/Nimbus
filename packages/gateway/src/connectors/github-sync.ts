import { itemPrimaryKey } from "../index/item-store.ts";
import {
  FETCH_ONE_TIMEOUT_MS,
  type FetchOneResult,
  type Syncable,
  type SyncContext,
  type SyncResult,
  syncNoopResult,
} from "../sync/types.ts";
import { githubPrExternalId, isGithubName } from "./_lib/github/ids.ts";
import { snapshotIntervalMs } from "./_lib/work-snapshot-run.ts";
import { fetchOneRecord } from "./fetch-one-record.ts";
import { readGithubCredentialPair } from "./github-api-base.ts";
import { buildGithubEventHeaders, pullDetailUrl } from "./github-rest-support.ts";
import { syncGithubUserEvents } from "./github-sync/events-sync.ts";
import { upsertPr } from "./github-sync/pr-row.ts";
import { RecordRetryLater } from "./github-sync/record-retry.ts";
import { type GithubBase, SERVICE_ID } from "./github-sync/row-basics.ts";
import { fetchSameOriginOnly } from "./same-origin-fetch.ts";
import { numberField } from "./unknown-record.ts";

export { processEvent } from "./github-sync/events.ts";
export { enrichPrDetail } from "./github-sync/pr-enrich.ts";
export {
  extractPrMetadataForIndex,
  type MergeableStateRefreshInput,
  shouldRefreshMergeableState,
  upsertPr,
} from "./github-sync/pr-row.ts";
export {
  type FallbackPrCandidate,
  type GithubRowSelection,
  type OpenRecheckCandidate,
  type StoredGithubItem,
  selectOpenRecheckCandidates,
  selectPrEnrichCandidates,
  selectStoredGithubItem,
} from "./github-sync/stored-rows.ts";

/**
 * Reads the stored PAT and `github.api_base` as ONE consistent pair (`readGithubCredentialPair`:
 * base, PAT, base again). Absent base means github.com; a present but invalid base, or a base that
 * changed mid-read (a re-auth landed), FAILS CLOSED (`null`, with a service-named warning that never
 * carries the value): the stored PAT belongs to that instance and must not go anywhere else. A
 * missing or empty PAT is also `null` (unconfigured), without a warning.
 */
async function readGithubPair(
  ctx: SyncContext,
): Promise<{ readonly pat: string; readonly base: GithubBase } | null> {
  const pair = await readGithubCredentialPair((k) => ctx.getSecret(k));
  if (pair.kind !== "ok") {
    ctx.logger.warn(
      { service: SERVICE_ID },
      pair.kind === "invalid"
        ? "github: the stored api_base is not a valid GitHub Enterprise Server base; making no request"
        : "github: the stored api_base changed while the credential was read; making no request this pass",
    );
    return null;
  }
  if (pair.pat === null || pair.pat === "") return null;
  return { pat: pair.pat, base: pair.base };
}

/**
 * `https://<host>/<owner>/<repo>/pull/<n>` — the only shape targeted fetch supports.
 *
 * Anchored at both ends and every quantifier bounded: the caller-supplied URL reaches an API
 * path, so a permissive pattern here is a request-forgery surface, not a convenience.
 */
const GITHUB_PR_URL_RE = /^https?:\/\/[^/]+\/([\w.-]{1,100})\/([\w.-]{1,100})\/pull\/(\d{1,10})$/;

/** Whether `url` is an https URL on exactly `webOrigin` (scheme, host and port). */
function urlIsOnOrigin(url: string, webOrigin: string): boolean {
  try {
    return new URL(url).origin === webOrigin;
  } catch {
    return false;
  }
}

type ParsedGithubPrUrl = { readonly owner: string; readonly repo: string; readonly num: string };

/**
 * Pure, synchronous, NETWORK-FREE parse of a GitHub PR URL. Single source of truth for "does this
 * URL match the shape `fetchOne` supports" — reused by `fetchOnePullRequest` (below) AND by
 * `githubFetchOneUrlIsSupported` (the targeted-fetch orchestrator's pre-check, `sync/targeted-fetch.ts`),
 * so the two can never disagree about which URLs are supported.
 */
function parseGithubPrUrl(url: string): ParsedGithubPrUrl | null {
  const m = GITHUB_PR_URL_RE.exec(url);
  if (m === null) {
    return null;
  }
  const owner = m[1] as string;
  const repo = m[2] as string;
  // `[\w.-]` legally captures `.`/`..`, which `pullDetailUrl`'s unencoded interpolation would let
  // traverse the API path (e.g. `repos/../secret/pulls/1` — the WHATWG URL parser normalizes away
  // the `repos/` prefix). Reject outright rather than sanitize: neither is a real owner or repo.
  if (!isGithubName(owner) || !isGithubName(repo)) {
    return null;
  }
  return { owner, repo, num: m[3] as string };
}

/**
 * Whether `parseGithubPrUrl` accepts `url` — i.e. whether `fetchOne` would make an outbound
 * request for it. `sync/targeted-fetch.ts` calls this BEFORE appending an egress row, so a URL
 * shape `fetchOne` would decline (e.g. a PR's "Files changed" tab, `/pull/7/files`) never
 * ledgers an `authorized` row for a call that provably never left the machine (I29 Critical 2).
 */
export function githubFetchOneUrlIsSupported(url: string): boolean {
  return parseGithubPrUrl(url) !== null;
}

/**
 * Fetch and index ONE GitHub PR by its web URL. See `Syncable.fetchOne` for the contract: no
 * rate-limiter call, no egress append, no host-boundary check — those belong to the orchestrator
 * that calls this. This function's job is parse → call → map → upsert → return.
 */
async function fetchOnePullRequest(ctx: SyncContext, url: string): Promise<FetchOneResult> {
  const parsedUrl = parseGithubPrUrl(url);
  if (parsedUrl === null) {
    return { status: "unsupported_url" };
  }
  const { owner, repo, num: requestedNum } = parsedUrl;
  const pair = await readGithubPair(ctx);
  if (pair === null) {
    // No PAT, an invalid api_base, or an unstable pair: fail closed, no request (never api.github.com).
    return { status: "not_found", reason: "no_credential" };
  }
  const { pat, base } = pair;
  if (!urlIsOnOrigin(url, base.webOrigin)) {
    // The PAT belongs to ONE instance. The orchestrator's host boundary already claims only that
    // instance's host; this is the second, local check that a pasted URL names it.
    return { status: "unsupported_url" };
  }
  const repoFull = `${owner}/${repo}`;
  const fetched = await fetchOneRecord(() =>
    fetchSameOriginOnly(pullDetailUrl(base.restRoot, repoFull, Number.parseInt(requestedNum, 10)), {
      headers: buildGithubEventHeaders(pat, null),
      // Bounds this single-item fetch so `POST /v1/items/fetch` can never hang on a stalled
      // upstream response (see `FETCH_ONE_TIMEOUT_MS`'s doc comment in `sync/types.ts`).
      signal: AbortSignal.timeout(FETCH_ONE_TIMEOUT_MS),
    }),
  );
  if (!fetched.ok) {
    return fetched.miss;
  }
  const pr = fetched.record;
  // The returned itemId MUST reflect the row `upsertPr` actually wrote, which keys off the API
  // response's own `number` field (normalized, e.g. `007` -> `7`) — never the raw regex capture
  // from the caller's URL, which can differ from it (leading zeros, etc.).
  const num = numberField(pr, "number");
  if (num === undefined) {
    return { status: "not_found", reason: "upstream_error" };
  }
  upsertPr(ctx, repoFull, pr, Date.now(), url);
  return {
    status: "indexed",
    itemId: itemPrimaryKey(SERVICE_ID, githubPrExternalId(repoFull, num)),
  };
}

export type GithubSyncableOptions = {
  ensureGithubMcpRunning: () => Promise<void>;
  /** `[briefing] snapshot_interval_minutes`, read per sync so an edit applies without a restart. */
  snapshotIntervalMinutes?: () => number;
  /** Deadline of one snapshot attempt; absent is `SNAPSHOT_FETCH_TIMEOUT_MS` (tests inject a short one). */
  snapshotTimeoutMs?: number;
};

export function createGithubSyncable(options: GithubSyncableOptions): Syncable {
  const retry = new RecordRetryLater();
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 60 * 1000,
    initialSyncDepthDays: 30,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureGithubMcpRunning();
      const pair = await readGithubPair(ctx);
      if (pair === null) {
        return syncNoopResult(cursor, t0);
      }

      return syncGithubUserEvents(ctx, cursor, pair.pat, t0, pair.base, {
        snapIntervalMs: snapshotIntervalMs(options.snapshotIntervalMinutes?.()),
        snapTimeoutMs: options.snapshotTimeoutMs,
        retry,
      });
    },
    fetchOne: fetchOnePullRequest,
  };
}
