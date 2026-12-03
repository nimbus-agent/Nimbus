import { afterEach, beforeEach } from "bun:test";

import { ProviderRateLimiter } from "../../../../sync/rate-limiter.ts";
import {
  boundTestCapabilities,
  createMemoryIndexDb,
  createStubVault,
  silentSyncContextExtras,
} from "../../../connector-sync-test-helpers.ts";
import type { createGitlabSyncable } from "../../../gitlab-sync.ts";
import {
  decodeNimbusJsonCursorObject,
  encodeNimbusJsonCursor,
} from "../../../nimbus-json-cursor.ts";

/**
 * The fetch-stub harness the GitLab review-pass tests share (`../review-pass*.test.ts`): events answer `[]`,
 * the `/merge_requests` list answers the given merge requests, and the reviewers and discussions endpoints
 * answer per merge request.
 */

export const PREFIX = "nimbus-glab1:";
export const API = "https://gitlab.com/api/v4";
export const ENSURE_MCP = { ensureGitlabMcpRunning: async (): Promise<void> => {} };
export const PAT = "glpat-secret-value";

export type Call = { url: string; method: string; redirect: string | undefined; token: string };
const realFetch = globalThis.fetch;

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
      const headers = new Headers(init?.headers);
      h.calls.push({
        url,
        method: init?.method ?? "GET",
        redirect: init?.redirect,
        token: headers.get("private-token") ?? "",
      });
      return Promise.resolve(h.handler(url));
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
}

export function json(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers });
}

export function status(code: number, headers: Record<string, string> = {}): Response {
  return new Response("x", { status: code, headers });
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
  const vault = createStubVault({ "gitlab.pat": PAT });
  const warns: string[] = [];
  const ctx = {
    db,
    vault,
    ...silentSyncContextExtras(),
    rateLimiter: limiter,
    ...boundTestCapabilities(db, vault, "gitlab"),
    logger: {
      info: () => {},
      debug: () => {},
      error: () => {},
      warn: (obj: unknown, msg?: string) => warns.push(JSON.stringify(obj) + String(msg)),
    },
  } as unknown as Parameters<ReturnType<typeof createGitlabSyncable>["sync"]>[0];
  // The side passes that run before the review pass would spend the tokens a test counts.
  ctx.prFileCandidates = () => [];
  return { db, ctx, warns };
}

export function mrHit(iid: number, updatedAt = "2026-11-02T00:00:00Z", path = "g/p") {
  return {
    iid,
    title: `mr ${String(iid)}`,
    state: "opened",
    created_at: "2026-11-01T00:00:00Z",
    updated_at: updatedAt,
    web_url: `https://gitlab.com/${path}/-/merge_requests/${String(iid)}`,
    references: { full: `${path}!${String(iid)}` },
    author: { id: 1, username: "owner", name: "The Owner" },
  };
}

type Endpoints = {
  reviewers?: (iid: number, url: string) => Response;
  discussions?: (iid: number, url: string) => Response;
  list?: () => Response;
};

/** Events -> `[]`; the list -> `mrs`; the two review endpoints per merge request. */
export function route(mrs: Array<Record<string, unknown>>, e: Endpoints = {}): void {
  h.handler = (url) => {
    const u = new URL(url);
    if (u.pathname === "/api/v4/merge_requests") return e.list?.() ?? json(mrs);
    const m = /^\/api\/v4\/projects\/[^/]+\/merge_requests\/(\d+)\/(reviewers|discussions)$/.exec(
      u.pathname,
    );
    if (m !== null) {
      const iid = Number(m[1]);
      return m[2] === "reviewers"
        ? (e.reviewers?.(iid, url) ?? json([]))
        : (e.discussions?.(iid, url) ?? json([]));
    }
    return json([]);
  };
}

export const reviewCalls = (): Call[] =>
  h.calls.filter((c) => /\/merge_requests\/\d+\/(reviewers|discussions)/.test(c.url));

export function cursor(extra: Record<string, unknown> = {}): string {
  return encodeNimbusJsonCursor(PREFIX, {
    v: 2,
    after: "2026-11-01T00:00:00.000Z",
    page: 1,
    pipelines: {},
    ...extra,
  });
}

/** Re-encodes a returned cursor with some fields replaced (to make the pass due again). */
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
      "SELECT id, type, external_id, author_id, body_preview, modified_at, resolve_key, parent_item_id, metadata FROM item WHERE service = 'gitlab' AND external_id = ?",
    )
    .get(externalId) as Row | null;
}

export const metaOf = (r: Row | null): Record<string, unknown> =>
  JSON.parse(r?.metadata ?? "{}") as Record<string, unknown>;

export const reviewer = (userId: number, state: string, username = "alice") => ({
  user: { id: userId, username, name: `${username} L` },
  state,
  created_at: "2026-11-03T10:00:00Z",
});

export const note = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  body: `note ${String(id)}`,
  author: { id: 7, username: "bob", name: "Bob B" },
  created_at: "2026-11-03T10:00:00Z",
  updated_at: "2026-11-03T11:00:00Z",
  system: false,
  ...extra,
});
