// The GitGuardian REST calls the gateway sync makes (slice 4, G3/G5/G6): one guarded GET and the
// rule that turns a `Link` header into the next page's cursor VALUE.
//
// The guarded GET awaits the rate limiter once per outbound request (each same-origin redirect hop
// included), sends `Authorization: Token <key>` through `fetchSameOriginOnly`, cancels a failed
// response's body unread, and accepts a 2xx body only when it is a JSON array of plain objects.
// Nothing it logs carries a body, a parser message, a query string, the key or the `Link` header.

import type { SyncContext } from "../sync/types.ts";
import { nextPageUrl } from "./link-header.ts";
import { fetchSameOriginOnly, RedirectRefusedError } from "./same-origin-fetch.ts";
import { asRecord } from "./unknown-record.ts";

export const GITGUARDIAN_SERVICE_ID = "gitguardian";
export const GITGUARDIAN_DEFAULT_API_URL = "https://api.gitguardian.com/v1";
export const GITGUARDIAN_PAGE_SIZE = 100;
const REQUEST_TIMEOUT_MS = 30_000;

export type GitguardianFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type GitguardianGetOutcome =
  | {
      readonly kind: "ok";
      readonly parsed: readonly Record<string, unknown>[];
      readonly bytes: number;
      readonly link: string | null;
    }
  | { readonly kind: "http_error"; readonly status: number; readonly bytes: number }
  | { readonly kind: "parse_error"; readonly bytes: number }
  | { readonly kind: "redirect_refused"; readonly bytes: number }
  | { readonly kind: "network_error"; readonly bytes: number };

/** The incident list page: newest first, no status filter, the cursor only as an encoded query value. */
export function incidentsUrl(root: string, cursor: string | null): string {
  const q = new URLSearchParams({ ordering: "-date", per_page: String(GITGUARDIAN_PAGE_SIZE) });
  if (cursor !== null) {
    q.set("cursor", cursor);
  }
  return `${root}/incidents/secrets?${q.toString()}`;
}

/** The first occurrence of one incident. */
export function occurrencesUrl(root: string, incidentId: number): string {
  const q = new URLSearchParams({ incident_id: String(incidentId), per_page: "1" });
  return `${root}/occurrences/secrets?${q.toString()}`;
}

/** The request path without its query (the cursor is server data and never logged). */
export function pathOf(url: string): string {
  return new URL(url).pathname;
}

function parseObjectArray(text: string): readonly Record<string, unknown>[] | null {
  let body: unknown;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (!Array.isArray(body)) {
    return null;
  }
  const out: Record<string, unknown>[] = [];
  for (const entry of body) {
    const row = asRecord(entry);
    if (row === undefined) {
      return null;
    }
    out.push(row);
  }
  return out;
}

/**
 * One guarded GET. Every failure is a kind, never a throw, and is logged once as a fixed reason with
 * the query-free path (and the status for an http error).
 */
export async function gitguardianGet(
  ctx: SyncContext,
  key: string,
  url: string,
  fetchImpl: GitguardianFetch,
): Promise<GitguardianGetOutcome> {
  const path = pathOf(url);
  const warn = (fields: Record<string, unknown>, msg: string): void => {
    ctx.logger.warn({ serviceId: GITGUARDIAN_SERVICE_ID, path, ...fields }, msg);
  };
  const limited: GitguardianFetch = async (u, init) => {
    await ctx.rateLimiter.acquire(GITGUARDIAN_SERVICE_ID);
    return fetchImpl(u, init);
  };
  let res: Response;
  try {
    res = await fetchSameOriginOnly(
      url,
      {
        headers: { Authorization: `Token ${key}`, Accept: "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
      limited,
    );
  } catch (err) {
    if (err instanceof RedirectRefusedError) {
      warn({ reason: "redirect refused" }, "gitguardian: request redirected to another origin");
      return { kind: "redirect_refused", bytes: 0 };
    }
    warn({ reason: "network error" }, "gitguardian: request failed");
    return { kind: "network_error", bytes: 0 };
  }
  if (!res.ok) {
    res.body?.cancel().catch(() => {});
    warn({ status: res.status, reason: "http error" }, "gitguardian: request failed");
    return { kind: "http_error", status: res.status, bytes: 0 };
  }
  let text: string;
  try {
    text = await res.text();
  } catch {
    warn({ reason: "body unreadable" }, "gitguardian: response body could not be read");
    return { kind: "network_error", bytes: 0 };
  }
  const bytes = Buffer.byteLength(text, "utf8");
  const parsed = parseObjectArray(text);
  if (parsed === null) {
    warn({ reason: "not an array of objects" }, "gitguardian: response did not parse");
    return { kind: "parse_error", bytes };
  }
  return { kind: "ok", parsed, bytes, link: res.headers.get("link") };
}

export type LinkCursor =
  | { readonly kind: "end" }
  | { readonly kind: "next"; readonly cursor: string }
  | { readonly kind: "rejected"; readonly reason: string; readonly origin: string | null };

/**
 * The next page's `cursor` VALUE from a `Link` header (G3). Kept only when the target resolves, sits on
 * the base's host and port, and uses the base's scheme (or `http` under an `https` base, GitGuardian's
 * own example). Anything else is rejected; the caller ends the walk. The raw header never leaves here.
 */
export function cursorFromLink(link: string | null, requestUrl: string, root: string): LinkCursor {
  const next = nextPageUrl(link);
  if (next === null) {
    return { kind: "end" };
  }
  let target: URL;
  try {
    target = new URL(next, requestUrl);
  } catch {
    return { kind: "rejected", reason: "next link does not parse", origin: null };
  }
  const base = new URL(root);
  const origin = target.origin;
  if (target.hostname !== base.hostname || target.port !== base.port) {
    return { kind: "rejected", reason: "next link is on another host or port", origin };
  }
  const schemeOk =
    target.protocol === base.protocol ||
    (base.protocol === "https:" && target.protocol === "http:");
  if (!schemeOk) {
    return { kind: "rejected", reason: "next link uses another scheme", origin };
  }
  const cursor = target.searchParams.get("cursor");
  if (cursor === null || cursor === "") {
    return { kind: "rejected", reason: "next link carries no cursor", origin };
  }
  return { kind: "next", cursor };
}
