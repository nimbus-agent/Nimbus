// Targeted fetch: which URLs name one issue of the configured site, and indexing that issue.

import { itemPrimaryKey } from "../../index/item-store.ts";
import { FETCH_ONE_TIMEOUT_MS, type FetchOneResult, type SyncContext } from "../../sync/types.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import {
  asRecord,
  basicAuthHeader,
  normalizeAtlassianSiteBaseUrl,
  stringField,
} from "../atlassian-api-sync-helpers.ts";
import { readConnectorSecret } from "../connector-vault.ts";
import { fetchOneMissForResponse } from "../fetch-miss-reason.ts";
import { loadJiraVaultCreds, SERVICE_ID } from "./base.ts";
import { jiraIndexOneIssue } from "./issue-row.ts";

/**
 * Just the normalized `jira.base_url`, independent of the `email`/`api_token` credentials
 * `loadJiraVaultCreds` also requires. `sync/targeted-fetch.ts`'s pre-dispatch `urlIsSupported`
 * check (via `jiraFetchOneUrlIsSupported` below) needs ONLY this to decide whether `fetchOneIssue`
 * would accept a request's base — reading the other two secrets there too would be pointless
 * Vault traffic on every targeted-fetch request that never reaches `fetchOne`.
 */
export async function jiraConfiguredBaseUrl(vault: NimbusVault): Promise<string | null> {
  const baseRaw = await readConnectorSecret(vault, "jira", "base_url");
  if (baseRaw === null || baseRaw === "") {
    return null;
  }
  const baseUrl = normalizeAtlassianSiteBaseUrl(baseRaw);
  return baseUrl === "" ? null : baseUrl;
}

/**
 * Whether `basePath` (the configured base URL's `pathname`) is a genuine prefix of
 * `requestPath` — `/jira` matches `/jira` and `/jira/browse/ENG-1`, but never `/jiraxyz`. A root
 * base (`/`, the common no-context-path case) imposes no constraint: every request path is under
 * it.
 */
function pathIsUnderBase(basePath: string, requestPath: string): boolean {
  const trimmed = basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
  if (trimmed === "") {
    return true;
  }
  return requestPath === trimmed || requestPath.startsWith(`${trimmed}/`);
}

/**
 * Whether `url` — the caller's targeted-fetch request — actually belongs to the Jira instance
 * `configuredBaseUrl` (the normalized, Vault-configured `jira.base_url`) names: scheme, host,
 * port AND path prefix must all agree.
 *
 * The host boundary (`sync/fetch-host-boundary.ts`) proves only that the request's HOST is
 * claimed by Jira; it says nothing about scheme, port, or a context path
 * (`https://acme.atlassian.net/jira`). Without this check, a caller `/browse/` URL whose spelling
 * merely diverges from the configured base — most concretely, a context path the caller's URL
 * omits — would still dispatch, and `jiraIndexOneIssue` would write `resolve_key` under the
 * CONFIGURED base rather than the CALLER's URL: a stored key the caller's own link can never
 * resolve again, so a resolve-then-fetch client loops forever.
 *
 * Both sides are re-parsed with `new URL()` (never compared as raw strings) so a spelling variant
 * that collapses to the same origin under URL normalization — an explicit default port, a
 * trailing slash — is accepted rather than treated as a mismatch; in practice this rarely matters
 * for the port/slash cases specifically, since `index/item-store.ts`'s `upsertIndexedItemForSync`
 * already canonicalizes `resolve_key` through the same `new URL()`-based `canonicalizeUrl` at the
 * write chokepoint, but a context-path mismatch is a genuine path difference `canonicalizeUrl`
 * cannot and does not paper over.
 */
export function jiraUrlMatchesConfiguredBase(url: string, configuredBaseUrl: string): boolean {
  let base: URL;
  let requested: URL;
  try {
    base = new URL(configuredBaseUrl);
    requested = new URL(url);
  } catch {
    return false;
  }
  if (base.protocol !== requested.protocol || base.host !== requested.host) {
    return false;
  }
  return pathIsUnderBase(base.pathname, requested.pathname);
}

/**
 * `<base>/browse/<KEY>-<N>` — emitted by both Cloud and Server/DC.
 *
 * Anchored at both ends and every quantifier bounded: the caller-supplied URL feeds an API path.
 *
 * KNOWN BOUND: a Jira Server/Data Center instance mounted under a context path (a common
 * self-hosted deployment shape, e.g. `https://jira.acme.com/jira/browse/ABC-1`) can never match
 * this regex — `[^/]+` stops at the first `/` after the host, so the path must start with
 * `/browse/` directly. Such a URL is `unsupported_url` here, same as the board-deep-link bound
 * documented on `jiraKeyFromUrl` below: declining is free (zero network calls), so this is a
 * capability gap, not a correctness bug, but a context-pathed Jira Server cannot be
 * targeted-fetched by ANY URL shape today.
 */
export const JIRA_BROWSE_URL_RE = /^https?:\/\/[^/]+\/browse\/([A-Z][A-Z0-9_]{0,50}-\d{1,10})$/;

/**
 * A board/backlog deep link carrying `selectedIssue=<KEY>-<N>` in the query string. Deliberately
 * bounded on purpose: Jira's other shapes (agile boards, `/projects/X/issues/...`) vary too much
 * across Cloud and Server to support blind, and `unsupported_url` is what declining them is for —
 * this function does not guess a key from an arbitrary path.
 */
const JIRA_SELECTED_ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]{0,50}-\d{1,10}$/;

/**
 * Extracts an issue key from either supported shape, or returns `null` for anything else
 * (including an unparseable URL or a non-http(s) scheme).
 */
function jiraKeyFromUrl(url: string): string | null {
  const browseMatch = JIRA_BROWSE_URL_RE.exec(url);
  if (browseMatch !== null) {
    return browseMatch[1] as string;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  const selected = parsed.searchParams.get("selectedIssue");
  if (selected !== null && JIRA_SELECTED_ISSUE_KEY_RE.test(selected)) {
    // KNOWN BOUND: `jiraIndexOneIssue` always writes `resolve_key` as the issue's canonical
    // `<base>/browse/<KEY>` URL (see its `browseUrl` construction), never this board/backlog deep
    // link — that's intentional, since the `/browse/` URL is the durable, shareable identity for
    // the issue and this board URL is one of arbitrarily many deep links that can point at it. It
    // does mean a fetch initiated from THIS board URL indexes the issue under a DIFFERENT key, so
    // re-opening a resolve-by-URL panel on the same board URL will miss again and re-fetch rather
    // than resolve on the first try — bounded by the connector's rate limiter, but not the
    // one-shot fix a `/browse/` link gets. Do not "fix" this by writing the board URL as the
    // resolve key instead: that would make the row unresolvable from its own canonical link.
    return selected;
  }
  return null;
}

/**
 * Whether `jiraKeyFromUrl` accepts `url` — i.e. whether `fetchOne` would make an outbound request
 * for it. `sync/targeted-fetch.ts` calls this BEFORE appending an egress row, so a URL shape
 * `fetchOne` would decline (e.g. a board deep link with no `selectedIssue`, or a context-pathed
 * Jira Server URL) never ledgers an `authorized` row for a call that provably never left the
 * machine (I29 Critical 2).
 *
 * `configuredBaseUrl` — when the caller has one to give (assemble.ts's dispatcher fetches it
 * fresh, same as the host map, never cached) — additionally runs `jiraUrlMatchesConfiguredBase`,
 * so this predicate stays in lockstep with `fetchOneIssue`'s own base-URL check below: a URL
 * `fetchOneIssue` will reject for a base mismatch must ALSO be declined here, or the egress
 * append above would over-claim for a call that never reaches the network. Omitting it (the
 * argument is optional) falls back to the shape-only check — never a mismatch beyond what
 * `jiraKeyFromUrl` already catches.
 */
export function jiraFetchOneUrlIsSupported(
  url: string,
  configuredBaseUrl?: string | null,
): boolean {
  if (jiraKeyFromUrl(url) === null) {
    return false;
  }
  if (configuredBaseUrl === undefined || configuredBaseUrl === null) {
    return true;
  }
  return jiraUrlMatchesConfiguredBase(url, configuredBaseUrl);
}

/**
 * Fetch and index ONE Jira issue by its web URL. See `Syncable.fetchOne` for the contract: no
 * rate-limiter call, no egress append, no host-boundary check — those belong to the orchestrator
 * that calls this. This function's job is parse → call → map → upsert → return.
 */
export async function fetchOneIssue(ctx: SyncContext, url: string): Promise<FetchOneResult> {
  const requestedKey = jiraKeyFromUrl(url);
  if (requestedKey === null) {
    return { status: "unsupported_url" };
  }
  const creds = await loadJiraVaultCreds(ctx);
  if (creds === null) {
    return { status: "not_found", reason: "no_credential" };
  }
  // The host boundary (`sync/fetch-host-boundary.ts`) proves only that `url`'s HOST is claimed by
  // Jira — it does not check scheme, port, or a context path. A caller URL whose spelling
  // diverges from the CONFIGURED base (chiefly: the base has a context path the caller's URL
  // omits) must be rejected here, before any outbound request — dispatching anyway would write
  // `resolve_key` under the configured base, a key the caller's own URL could never resolve
  // again.
  if (!jiraUrlMatchesConfiguredBase(url, creds.baseUrl)) {
    return { status: "unsupported_url" };
  }
  const detailUrl = `${creds.baseUrl}/rest/api/3/issue/${encodeURIComponent(requestedKey)}`;
  let res: Response;
  try {
    res = await fetch(detailUrl, {
      headers: {
        Accept: "application/json",
        Authorization: basicAuthHeader(creds.email, creds.token),
      },
      // Bounds this single-item fetch so `POST /v1/items/fetch` can never hang on a stalled
      // upstream response (see `FETCH_ONE_TIMEOUT_MS`'s doc comment in `sync/types.ts`). Covers
      // the body read below too — an abort mid-stream rejects `res.text()`, caught by the same
      // handler.
      signal: AbortSignal.timeout(FETCH_ONE_TIMEOUT_MS),
    });
  } catch {
    // A DNS/TLS/connect failure can carry the request URL — which embeds the Vault-stored
    // `base_url` — in its message. Swallow it entirely rather than let it propagate.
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
  const issue = asRecord(parsed);
  if (issue === undefined) {
    return { status: "not_found", reason: "upstream_error" };
  }
  // The returned itemId MUST reflect the row `jiraIndexOneIssue` actually wrote, which keys off
  // the API response's own `key` field — never the raw regex capture from the caller's URL. A
  // Jira issue can be MOVED between projects, which changes its key; an old `/browse/` link then
  // 200s with the issue's CURRENT key, which can differ from the one in the URL.
  //
  // KNOWN BOUND, same shape as the board-deep-link and context-path bounds documented above: a
  // `/browse/` link to an issue that has since MOVED indexes the issue under its CURRENT key, with
  // `resolve_key` set to the issue's CURRENT canonical URL — never the caller's original (now
  // stale) `/browse/<old-key>` link. This is intentional, not a bug to fix: the row id is derived
  // from the API response's key, so the periodic sync owns this row and would overwrite any
  // caller-URL key with the canonical one on its next pass regardless — storing the old URL would
  // be transient and inconsistent, and the issue's canonical URL has genuinely changed. The
  // consequence is that a resolve-by-URL panel opened on the OLD link keeps missing and
  // re-fetching rather than resolving on the first try — bounded by the connector's rate limiter,
  // but not the one-shot fix an unmoved issue's `/browse/` link gets.
  const returnedKey = stringField(issue, "key");
  if (returnedKey === undefined || returnedKey === "") {
    return { status: "not_found", reason: "upstream_error" };
  }
  // `jiraIndexOneIssue` returns `false` only when the issue object it's handed has no usable
  // `key` — but that's the SAME `issue` object, and the same field, already checked above as
  // `returnedKey`. There is no code path here where it returns `false`.
  jiraIndexOneIssue({
    ctx,
    issue,
    syncTime: Date.now(),
    baseUrl: creds.baseUrl,
    maxUpdatedIso: { value: "" },
  });
  return { status: "indexed", itemId: itemPrimaryKey(SERVICE_ID, returnedKey) };
}
