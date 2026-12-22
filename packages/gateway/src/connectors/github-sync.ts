import type { Database } from "bun:sqlite";

import { itemPrimaryKey, webOriginUrlLikePattern } from "../index/item-store.ts";
import {
  FETCH_ONE_TIMEOUT_MS,
  type FetchOneResult,
  type Syncable,
  type SyncContext,
  type SyncResult,
  syncNoopResult,
} from "../sync/types.ts";
import { githubPrExternalId } from "./_lib/github/ids.ts";
import { snapshotIntervalMs } from "./_lib/work-snapshot-run.ts";
import { fetchOneMissForResponse } from "./fetch-miss-reason.ts";
import { readGithubCredentialPair } from "./github-api-base.ts";
import { buildGithubEventHeaders, pullDetailUrl } from "./github-rest-support.ts";
import { syncGithubUserEvents } from "./github-sync/events-sync.ts";
import { upsertPr } from "./github-sync/pr-row.ts";
import { type GithubBase, SERVICE_ID } from "./github-sync/row-basics.ts";
import { fetchSameOriginOnly } from "./same-origin-fetch.ts";
import { asRecord, numberField } from "./unknown-record.ts";

export { processEvent } from "./github-sync/events.ts";
export { enrichPrDetail } from "./github-sync/pr-enrich.ts";
export {
  extractPrMetadataForIndex,
  type MergeableStateRefreshInput,
  shouldRefreshMergeableState,
  upsertPr,
} from "./github-sync/pr-row.ts";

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

export interface FallbackPrCandidate {
  readonly externalId: string;
  readonly repoFull: string;
  readonly num: number;
  /** The row's `url`. Never null in practice: a null-url row is not selected (fail closed). */
  readonly url: string | null;
}

/**
 * True when `metadata` (a JSON blob) already carries a non-null `additions` field.
 * Unparseable JSON returns `false` — mirrors the SQL's `NOT json_valid(metadata)` arm:
 * a row that cannot be proven to have stats must remain a candidate, never be skipped.
 */
function metadataHasStats(metadata: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadata) as unknown;
  } catch {
    return false;
  }
  const rec = asRecord(parsed);
  if (rec === undefined) {
    return false;
  }
  const additions = rec["additions"];
  return additions !== undefined && additions !== null;
}

/**
 * Candidates for a pull-detail re-fetch. Two independent reasons:
 *   1. the title is still the id-only `PR #<n>` fallback (the events feed omits
 *      `title` on `PullRequestEvent` payloads), or
 *   2. size statistics are missing — `additions`/`deletions`/`changed_files`/
 *      `commits` exist only on the single-PR response, never on events or the
 *      list endpoint.
 *
 * The SQL `WHERE` deliberately over-selects: its `title LIKE 'PR #%'` arm also
 * matches a REAL title that merely starts with that text (e.g. `"PR #142 fix
 * bug"`), and `upsertPr` writes GitHub's real title back unchanged, so such a
 * row would otherwise re-qualify forever — permanently occupying a slot in the
 * `MAX_ENRICH_PER_TICK`-capped, `modified_at DESC`-ordered result and starving
 * rows that genuinely still need enrichment. The JS loop below narrows each
 * over-selected row to the exact two reasons: keep it only if the title is the
 * EXACT `PR #<num>` fallback, or its stats are still missing. Since the SQL
 * already guarantees every row matched one of the two arms, a row that is not
 * the exact fallback and already has stats can only have matched via the LIKE
 * over-select, so skipping it is safe and sufficient.
 *
 * `json_extract` is used (via `metadataHasStats`) rather than a LIKE over the
 * raw metadata blob so a PR body mentioning "additions" cannot mask a
 * genuinely missing field. `OR` does NOT short-circuit SQLite's evaluation
 * order in a way that is guaranteed by contract. Measured behaviour (bun 1.3.14 /
 * SQLite 3.53.0): the bare `OR` form DOES short-circuit per row in WHERE-clause
 * context and does not throw; the same expression in a SELECT-list value context
 * DOES throw. Rather than depend on that context distinction, the `json_extract`
 * arm is wrapped in a
 * `CASE WHEN json_valid(metadata) THEN … ELSE 1 END` guard, mirrored by
 * `metadataHasStats`'s parse-failure fallback: a row whose metadata cannot be
 * parsed must remain a CANDIDATE (the `ELSE 1`), because malformed JSON must
 * never be treated as "has stats" — that would incorrectly skip a row that
 * cannot be proven enriched. A bot PR (`$.bot_pr`) is never a candidate: the bot-PR pass owns its
 * detail fetch, and a year of them must not use this budget (same malformed-JSON guard).
 */
// lane-census: scope=pr service=github
export function selectPrEnrichCandidates(
  db: Database,
  limit: number,
  webOrigin: string,
): FallbackPrCandidate[] {
  const rows = db
    .query(
      String.raw`SELECT external_id, title, metadata, url FROM item
         WHERE service = 'github' AND type = 'pr'
           AND url LIKE ? ESCAPE '\'
           AND (
             title LIKE 'PR #%'
             OR CASE
                  WHEN json_valid(metadata) THEN json_extract(metadata, '$.additions') IS NULL
                  ELSE 1
                END
           )
           AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.bot_pr') IS NULL ELSE 1 END
         ORDER BY modified_at DESC LIMIT ?`,
    )
    .all(webOriginUrlLikePattern(webOrigin), limit * 3) as {
    external_id: string;
    title: string;
    metadata: string;
    url: string | null;
  }[]; // over-select; JS narrows below
  const out: FallbackPrCandidate[] = [];
  for (const r of rows) {
    const hash = r.external_id.lastIndexOf("#");
    if (hash <= 0) continue;
    const repoFull = r.external_id.slice(0, hash);
    const num = Number.parseInt(r.external_id.slice(hash + 1), 10);
    if (!Number.isFinite(num)) continue;
    const isExactFallback = r.title === `PR #${String(num)}`;
    if (!isExactFallback && metadataHasStats(r.metadata)) continue; // only matched via the LIKE over-select
    out.push({ externalId: r.external_id, repoFull, num, url: r.url });
    if (out.length >= limit) break;
  }
  return out;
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

/** A capture that is entirely dots (`.`, `..`, `...`) is a path-traversal segment, not a name. */
const ALL_DOTS_RE = /^\.+$/;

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
  if (ALL_DOTS_RE.test(owner) || ALL_DOTS_RE.test(repo)) {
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
  let res: Response;
  try {
    res = await fetchSameOriginOnly(
      pullDetailUrl(base.restRoot, repoFull, Number.parseInt(requestedNum, 10)),
      {
        headers: buildGithubEventHeaders(pat, null),
        // Bounds this single-item fetch so `POST /v1/items/fetch` can never hang on a stalled
        // upstream response (see `FETCH_ONE_TIMEOUT_MS`'s doc comment in `sync/types.ts`). Covers
        // the body read below too — an abort mid-stream rejects `res.text()`, caught by the same
        // handler.
        signal: AbortSignal.timeout(FETCH_ONE_TIMEOUT_MS),
      },
    );
  } catch {
    // A DNS/TLS/connect failure can carry the request URL in its message. Swallow it entirely
    // rather than let it propagate — mirrors gitlab-sync.ts/jenkins-sync.ts/jira-sync.ts, whose
    // fetchOne already reports not_found (never a 500) for the same offline condition.
    return { status: "not_found", reason: "unreachable" };
  }
  if (!res.ok) {
    return fetchOneMissForResponse(res.status);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await res.text()) as unknown;
  } catch {
    return { status: "not_found", reason: "upstream_error" };
  }
  const pr = asRecord(parsed);
  if (pr === undefined) {
    return { status: "not_found", reason: "upstream_error" };
  }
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

      return syncGithubUserEvents(
        ctx,
        cursor,
        pair.pat,
        t0,
        pair.base,
        snapshotIntervalMs(options.snapshotIntervalMinutes?.()),
        options.snapshotTimeoutMs,
      );
    },
    fetchOne: fetchOnePullRequest,
  };
}
