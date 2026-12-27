import { afterEach, beforeEach } from "bun:test";

import { ProviderRateLimiter } from "../../../../sync/rate-limiter.ts";
import {
  boundTestCapabilities,
  createMemoryIndexDb,
  createStubVault,
  silentSyncContextExtras,
} from "../../../connector-sync-test-helpers.ts";
import type { createGithubSyncable } from "../../../github-sync.ts";
import {
  decodeNimbusJsonCursorObject,
  encodeNimbusJsonCursor,
} from "../../../nimbus-json-cursor.ts";

/**
 * The fetch-stub harness the GitHub review-pass tests share (`../review-pass*.test.ts`), in the style of
 * `github-sync.snapshot.test.ts`: events answer `[]`, the `authored_open` search answers the given hits, and
 * the three review endpoints answer per pull request.
 */

export const PREFIX = "nimbus-ghub1:";
const API = "https://api.github.com";
const AUTHORED = "is:open is:pr author:@me";
export const ENSURE_MCP = { ensureGithubMcpRunning: async (): Promise<void> => {} };

export type Call = { url: string; method: string; redirect: string | undefined };
const realFetch = globalThis.fetch;

/** The stubbed fetch's state: every request made, and the handler answering them. */
export const h: { calls: Call[]; handler: (url: string) => Response } = {
  calls: [],
  handler: () => json([]),
};

/** Installs the recording `fetch` before each test of the calling file, and restores it after. */
export function installStubbedFetch(): void {
  beforeEach(() => {
    h.calls = [];
    h.handler = () => json([]);
    globalThis.fetch = ((input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String(input);
      h.calls.push({ url, method: init?.method ?? "GET", redirect: init?.redirect });
      return Promise.resolve(h.handler(url));
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
}

export function rateLimited(): Response {
  return new Response("limit", { status: 403, headers: { "x-ratelimit-remaining": "0" } });
}

export function json(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers });
}

/** A limiter that never runs dry, so the budget's own caps are what a test sees. */
export function plentifulLimiter(): ProviderRateLimiter {
  const l = new ProviderRateLimiter();
  l.acquire = async () => {};
  l.tryAcquire = async () => true;
  return l;
}

export function setup(limiter: ProviderRateLimiter = plentifulLimiter()) {
  const db = createMemoryIndexDb();
  const vault = createStubVault({ "github.pat": "pat-secret-value" });
  const warns: string[] = [];
  const extras = silentSyncContextExtras();
  const ctx = {
    db,
    vault,
    ...extras,
    rateLimiter: limiter,
    ...boundTestCapabilities(db, vault, "github"),
    logger: {
      info: () => {},
      debug: () => {},
      error: () => {},
      warn: (obj: unknown, msg?: string) => warns.push(JSON.stringify(obj) + String(msg)),
    },
  } as unknown as Parameters<ReturnType<typeof createGithubSyncable>["sync"]>[0];
  return { db, ctx, warns };
}

/** A limiter that grants `n` `tryAcquire` tokens per pass (`grant` refills), and never blocks `acquire`. */
export function perPassLimiter(): ProviderRateLimiter & { grant(n: number): void } {
  const l = new ProviderRateLimiter() as ProviderRateLimiter & { grant(n: number): void };
  let left = 0;
  l.acquire = async () => {};
  l.tryAcquire = async () => {
    if (left <= 0) return false;
    left -= 1;
    return true;
  };
  l.grant = (n) => {
    left = n;
  };
  return l;
}

/**
 * `setup` with the GitHub side passes (PR detail enrichment, open-item recheck, PR changed files) given no candidates: they run
 * before the review pass on every tick and would spend the per-pass tokens these tests count.
 */
export function setupPassOnly(limiter: ProviderRateLimiter) {
  const s = setup(limiter);
  s.ctx.prEnrichCandidates = () => [];
  s.ctx.githubOpenRecheckCandidates = () => [];
  s.ctx.prFileCandidates = () => [];
  return s;
}

export function prHit(num: number, updatedAt = "2026-11-02T00:00:00Z"): Record<string, unknown> {
  return {
    number: num,
    title: `pr ${String(num)}`,
    html_url: `https://github.com/o/r/pull/${String(num)}`,
    state: "open",
    repository_url: `${API}/repos/o/r`,
    user: { login: "octo" },
    created_at: "2026-11-01T00:00:00Z",
    updated_at: updatedAt,
    pull_request: { url: "x" },
    draft: false,
    labels: [],
  };
}

type Endpoints = {
  reviews?: (n: number, url: string) => Response;
  inline?: (n: number, url: string) => Response;
  convo?: (n: number, url: string) => Response;
  search?: () => Response;
};

/** Events -> `[]`; authored_open -> `prs`; other searches empty; the three review endpoints per PR. */
export function route(prs: Array<Record<string, unknown>>, e: Endpoints = {}): void {
  h.handler = (url) => {
    const u = new URL(url);
    if (u.pathname === "/search/issues") {
      if (u.searchParams.get("q") !== AUTHORED) return json({ total_count: 0, items: [] });
      return (
        e.search?.() ?? json({ total_count: prs.length, incomplete_results: false, items: prs })
      );
    }
    const m = /^\/repos\/o\/r\/(pulls|issues)\/(\d+)\/(reviews|comments)$/.exec(u.pathname);
    if (m !== null) {
      const n = Number(m[2]);
      if (m[3] === "reviews") return e.reviews?.(n, url) ?? json([]);
      if (m[1] === "pulls") return e.inline?.(n, url) ?? json([]);
      return e.convo?.(n, url) ?? json([]);
    }
    return json([], { etag: '"e"' });
  };
}

export const reviewCalls = (): Call[] =>
  h.calls.filter((c) => /\/(pulls|issues)\/\d+\/(reviews|comments)/.test(c.url));

export function cursor(extra: Record<string, unknown> = {}): string {
  return encodeNimbusJsonCursor(PREFIX, { etag: null, login: "octo", ...extra });
}

/** Re-encodes a returned cursor with some fields replaced (to make the pass or the snapshot due again). */
export function withCursor(raw: string | null, patch: Record<string, unknown>): string {
  return encodeNimbusJsonCursor(PREFIX, { ...decodeNimbusJsonCursorObject(raw, PREFIX), ...patch });
}

export type Row = {
  id: string;
  type: string;
  external_id: string;
  author_id: string | null;
  body_preview: string;
  modified_at: number;
  resolve_key: string | null;
  parent_item_id: string | null;
  metadata: string;
};

export function child(db: ReturnType<typeof createMemoryIndexDb>, externalId: string): Row | null {
  return db
    .query(
      "SELECT id, type, external_id, author_id, body_preview, modified_at, resolve_key, parent_item_id, metadata FROM item WHERE service = 'github' AND external_id = ?",
    )
    .get(externalId) as Row | null;
}

export const metaOf = (r: Row | null): Record<string, unknown> =>
  JSON.parse(r?.metadata ?? "{}") as Record<string, unknown>;

export const review = (
  id: number,
  state: string,
  login = "alice",
  extra: Record<string, unknown> = {},
) => ({
  id,
  state,
  body: `review ${String(id)}`,
  html_url: `https://github.com/o/r/pull/9#pullrequestreview-${String(id)}`,
  submitted_at: "2026-11-03T10:00:00Z",
  user: { login },
  ...extra,
});
