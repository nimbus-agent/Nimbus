import { afterEach, beforeEach } from "bun:test";

import { ProviderRateLimiter } from "../../../../sync/rate-limiter.ts";
import type { createBitbucketSyncable } from "../../../bitbucket-sync.ts";
import {
  boundTestCapabilities,
  createMemoryIndexDb,
  createStubVault,
  silentSyncContextExtras,
} from "../../../connector-sync-test-helpers.ts";
import {
  decodeNimbusJsonCursorObject,
  encodeNimbusJsonCursor,
} from "../../../nimbus-json-cursor.ts";

/**
 * The fetch-stub harness the Bitbucket review-pass tests share (`../review-pass*.test.ts`). The main sync's
 * own requests answer empty; `GET /user`, the per-workspace open-PR list, each PR's detail and its comments
 * are answered per test.
 */

export const PREFIX = "nimbus-bbkt1:";
export const API = "https://api.bitbucket.org/2.0";
export const ENSURE_MCP = { ensureBitbucketMcpRunning: async (): Promise<void> => {} };
export const SECRET = "bbkt-app-password-secret";
export const OWNER = "{owner-uuid}";

export type Call = { url: string; method: string; redirect: string | undefined; auth: string };
const realFetch = globalThis.fetch;

export const h: { calls: Call[]; handler: (url: string) => Response } = {
  calls: [],
  handler: () => json({ values: [], next: null }),
};

/** Installs the recording `fetch` before each test of the calling file, and restores it after. */
export function installStubbedFetch(): void {
  beforeEach(() => {
    h.calls = [];
    h.handler = () => json({ values: [], next: null });
    globalThis.fetch = ((input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String(input);
      h.calls.push({
        url,
        method: init?.method ?? "GET",
        redirect: init?.redirect,
        auth: new Headers(init?.headers).get("authorization") ?? "",
      });
      return Promise.resolve(h.handler(url));
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
}

export function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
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
  const vault = createStubVault({
    "bitbucket.username": "bb-user",
    "bitbucket.app_password": SECRET,
  });
  const warns: string[] = [];
  const ctx = {
    db,
    vault,
    ...silentSyncContextExtras(),
    rateLimiter: limiter,
    ...boundTestCapabilities(db, vault, "bitbucket"),
    logger: {
      info: () => {},
      debug: () => {},
      error: () => {},
      warn: (obj: unknown, msg?: string) => warns.push(JSON.stringify(obj) + String(msg)),
    },
  } as unknown as Parameters<ReturnType<typeof createBitbucketSyncable>["sync"]>[0];
  // The side passes that run before the review pass would spend the tokens a test counts.
  ctx.prFileCandidates = () => [];
  return { db, ctx, warns };
}

/** One entry of a workspace's open-PR list (`destination.repository.full_name` names its repo). */
export function listedPr(id: number, updatedOn = "2026-11-02T00:00:00Z", repo = "ws/app") {
  return {
    id,
    title: `pr ${String(id)}`,
    state: "OPEN",
    created_on: "2026-11-01T00:00:00Z",
    updated_on: updatedOn,
    author: { uuid: OWNER, display_name: "The Owner" },
    destination: { repository: { full_name: repo } },
    links: { html: { href: `https://bitbucket.org/${repo}/pull-requests/${String(id)}` } },
  };
}

export const participant = (uuid: string, extra: Record<string, unknown> = {}) => ({
  user: { uuid: `{${uuid}}`, display_name: `${uuid} L`, nickname: uuid },
  role: "REVIEWER",
  approved: false,
  state: null,
  participated_on: "2026-11-03T10:00:00Z",
  ...extra,
});

export const comment = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  content: { raw: `comment ${String(id)}` },
  user: { uuid: "{bob}", display_name: "Bob B", nickname: "bob" },
  created_on: "2026-11-03T10:00:00Z",
  updated_on: "2026-11-03T11:00:00Z",
  deleted: false,
  links: {
    html: { href: `https://bitbucket.org/ws/app/pull-requests/9/_/diff#comment-${String(id)}` },
  },
  ...extra,
});

type Endpoints = {
  user?: () => Response;
  /** The open-PR list of a workspace. */
  list?: (ws: string) => Response;
  detail?: (repo: string, id: number) => Response;
  comments?: (repo: string, id: number, url: string) => Response;
};

/** Routes the review pass's endpoints; everything else answers an empty page. */
export function route(
  prs: Array<Record<string, unknown>>,
  e: Endpoints = {},
  participants: unknown[] = [],
): void {
  h.handler = (url) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/2\.0/, "");
    if (path === "/user") return e.user?.() ?? json({ uuid: OWNER });
    const list = /^\/workspaces\/([^/]+)\/pullrequests\/[^/]+$/.exec(path);
    if (list !== null) return e.list?.(list[1] ?? "") ?? json({ values: prs, next: null });
    const m = /^\/repositories\/([^/]+\/[^/]+)\/pullrequests\/(\d+)(\/comments)?$/.exec(path);
    if (m !== null) {
      const repo = m[1] ?? "";
      const id = Number(m[2]);
      return m[3] === undefined
        ? (e.detail?.(repo, id) ?? json({ id, participants, links: {} }))
        : (e.comments?.(repo, id, url) ?? json({ values: [], next: null }));
    }
    return json({ values: [], next: null });
  };
}

export const reviewCalls = (): Call[] =>
  h.calls.filter((c) => /\/pullrequests\/\d+(\/comments)?(\?|$)/.test(c.url));
export const listCalls = (): Call[] =>
  h.calls.filter((c) => /\/workspaces\/[^/]+\/pullrequests\//.test(c.url));

/** A settled cursor whose repo list names `ws/app`, so the pass has a workspace to list. */
export function cursor(extra: Record<string, unknown> = {}): string {
  return encodeNimbusJsonCursor(PREFIX, {
    since: "2026-11-01T00:00:00.000Z",
    pendingRepos: [],
    reposNext: null,
    activeRepo: null,
    prNext: null,
    repositoryPagesExhausted: true,
    workspaces: ["ws"],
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
      "SELECT id, type, external_id, author_id, body_preview, modified_at, resolve_key, parent_item_id, metadata FROM item WHERE service = 'bitbucket' AND external_id = ?",
    )
    .get(externalId) as Row | null;
}

export const metaOf = (r: Row | null): Record<string, unknown> =>
  JSON.parse(r?.metadata ?? "{}") as Record<string, unknown>;
