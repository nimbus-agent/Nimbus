// A small in-memory GitHub for the feed tests: the events feed with an etag, single pull requests and
// issues, and the searches. It records every request, and answers 404 for what it does not hold.

import { upsertIndexedItem } from "../../index/item-store.ts";
import { ProviderRateLimiter } from "../../sync/rate-limiter.ts";
import type { SyncContext } from "../../sync/types.ts";
import {
  type createMemoryIndexDb,
  createStubVault,
  syncTestContext,
  urlFromFetchInput,
} from "../connector-sync-test-helpers.ts";
import { createGithubSyncable } from "../github-sync.ts";

export type FeedDb = ReturnType<typeof createMemoryIndexDb>;
type Rec = Record<string, unknown>;

export const iso = (ms: number): string =>
  new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;

/** What the feed really carries for a pull request since GitHub trimmed it: a number and API links. */
export function stubPr(num: number, repo = "acme/app"): Rec {
  return {
    url: `https://api.github.com/repos/${repo}/pulls/${String(num)}`,
    id: 9000 + num,
    number: num,
    head: { ref: `feat/${String(num)}`, sha: "h1", repo: { id: 1, name: "app" } },
    base: { ref: "main", sha: "b1", repo: { id: 1, name: "app" } },
  };
}

export function prEvent(action: string, num: number, atMs: number, repo = "acme/app"): Rec {
  return {
    id: String(atMs),
    type: "PullRequestEvent",
    repo: { id: 1, name: repo },
    created_at: iso(atMs),
    payload: { action, number: num, pull_request: stubPr(num, repo) },
  };
}

/** The whole record, as `GET /repos/{repo}/pulls/{n}` answers it. */
export function fullPr(num: number, updatedMs: number, over: Rec = {}): Rec {
  return {
    number: num,
    title: `Real title ${String(num)}`,
    body: `Body of ${String(num)}`,
    html_url: `https://github.com/acme/app/pull/${String(num)}`,
    user: { login: "author", id: 7 },
    labels: [{ name: "bug" }],
    state: "open",
    draft: false,
    merged: false,
    created_at: iso(updatedMs - 5 * DAY),
    updated_at: iso(updatedMs),
    head: { ref: `feat/${String(num)}` },
    additions: 5,
    deletions: 2,
    changed_files: 1,
    commits: 1,
    ...over,
  };
}

export function mergedPr(num: number, mergedMs: number): Rec {
  return fullPr(num, mergedMs + 5000, {
    state: "closed",
    merged: true,
    merged_at: iso(mergedMs),
    merge_commit_sha: `sha${String(num)}`,
  });
}

export function fullIssue(num: number, updatedMs: number, over: Rec = {}): Rec {
  return {
    number: num,
    title: `Issue title ${String(num)}`,
    body: "Issue body",
    html_url: `https://github.com/acme/app/issues/${String(num)}`,
    repository_url: "https://api.github.com/repos/acme/app",
    user: { login: "author", id: 7 },
    state: "open",
    created_at: iso(updatedMs - 5 * DAY),
    updated_at: iso(updatedMs),
    ...over,
  };
}

export class GithubWorld {
  /** Newest first, as GitHub sends it. */
  events: Rec[] = [];
  /** By `<repo>/pulls/<n>` or `<repo>/issues/<n>`: a record, or an HTTP status to answer. */
  readonly records = new Map<string, Rec | number>();
  /** Hits of the "my open pull requests" search. */
  authoredHits: Rec[] = [];
  readonly recordRequests: string[] = [];
  private etag = 0;

  /** Publishes a new event: the feed's etag changes, so the next tick reads the whole feed again. */
  publish(...newest: Rec[]): void {
    this.events = [...newest, ...this.events];
    this.etag += 1;
  }

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = urlFromFetchInput(input);
    if (!url.startsWith("https://api.github.com/")) throw new Error(`request left GitHub: ${url}`);
    const path = url.slice("https://api.github.com/".length);
    if (path === "user") return Response.json({ login: "octocat" });
    if (path.startsWith("users/octocat/events")) {
      const tag = `"e${String(this.etag)}"`;
      const seen = new Headers(init?.headers).get("if-none-match");
      if (seen === tag) return new Response(null, { status: 304 });
      return Response.json(this.events, { headers: { etag: tag } });
    }
    if (path.startsWith("search/issues")) {
      const authored = decodeURIComponent(path).includes("author:@me");
      const items = authored ? this.authoredHits : [];
      return Response.json({ total_count: items.length, incomplete_results: false, items });
    }
    const m = /^repos\/(.+\/(?:pulls|issues)\/\d+)$/.exec(path);
    if (m === null) return Response.json([]);
    const key = m[1] as string;
    this.recordRequests.push(key);
    const hit = this.records.get(key) ?? 404;
    if (typeof hit === "number") return Response.json({ message: "no" }, { status: hit });
    return Response.json(hit);
  }) as unknown as typeof fetch;

  /** The record requests since the last call. */
  takeRequests(): string[] {
    return this.recordRequests.splice(0);
  }
}

/**
 * One syncable over one database, ticked by hand; `globalThis.fetch` must be the world's. The limiter never
 * makes it wait: the tests count requests, not seconds.
 */
export function feedSession(
  db: FeedDb,
  depth: SyncContext["depth"] = "full",
): { ctx: SyncContext; tick: () => Promise<void> } {
  const ctx: SyncContext = {
    ...syncTestContext(db, createStubVault({ "github.pat": "pat-value" }), "github", depth),
    rateLimiter: new ProviderRateLimiter({
      github: { requestsPerMinute: 600_000, burstSize: 1000 },
    }),
  };
  const syncable = createGithubSyncable({ ensureGithubMcpRunning: async () => {} });
  let cursor: string | null = null;
  return {
    ctx,
    tick: async () => {
      cursor = (await syncable.sync(ctx, cursor)).cursor;
    },
  };
}

export type StoredRow = {
  title: string;
  body: string | null;
  body_preview: string | null;
  body_complete: number;
  url: string | null;
  canonical_url: string | null;
  resolve_key: string | null;
  author_id: string | null;
  modified_at: number;
  synced_at: number;
  metadata: string;
};

export function rowOf(db: FeedDb, externalId: string): StoredRow & { meta: Rec } {
  const row = db
    .query<StoredRow, [string]>("SELECT * FROM item WHERE service = 'github' AND external_id = ?")
    .get(externalId);
  if (row === null) throw new Error(`no row ${externalId}`);
  return { ...row, meta: JSON.parse(row.metadata) as Rec };
}

/** Moves a row's clocks back, as if `ms` had passed since it was written. */
export function age(db: FeedDb, externalId: string, ms: number): void {
  db.run("UPDATE item SET synced_at = synced_at - ? WHERE external_id = ?", [ms, externalId]);
  for (const path of ["$.not_found_at_ms", "$.record_read_at_ms"]) {
    db.run(
      `UPDATE item SET metadata = json_set(metadata, ?, json_extract(metadata, ?) - ?)
        WHERE external_id = ? AND json_extract(metadata, ?) IS NOT NULL`,
      [path, path, ms, externalId, path],
    );
  }
}

/** A row as v12.20.1 left it after a trimmed event: no link, no title, the sync time as its date. */
export function seedDamagedPr(db: FeedDb, num: number, syncedAt: number, repo = "acme/app"): void {
  upsertIndexedItem(db, {
    service: "github",
    type: "pr",
    externalId: `${repo}#${String(num)}`,
    title: `PR #${String(num)}`,
    body: "",
    url: null,
    canonicalUrl: null,
    modifiedAt: syncedAt,
    metadata: { draft: false, labels: [], repo, number: num, meta_v: 3 },
    syncedAt,
  });
}

/** Any linked `github` row, to say which instance a repository belongs to. */
export function seedLinked(
  db: FeedDb,
  num: number,
  origin: string,
  repo: string,
  over: { modifiedAt?: number; syncedAt?: number; meta?: Rec; type?: "pr" | "issue" } = {},
): void {
  const type = over.type ?? "pr";
  const issue = type === "issue";
  const link = `${origin}/${repo}/${issue ? "issues" : "pull"}/${String(num)}`;
  upsertIndexedItem(db, {
    service: "github",
    type,
    externalId: issue ? `${repo}#issue-${String(num)}` : `${repo}#${String(num)}`,
    title: `Stored ${String(num)}`,
    body: "Stored body",
    url: link,
    canonicalUrl: link,
    modifiedAt: over.modifiedAt ?? 1_000_000,
    metadata: { repo, number: num, state: "open", additions: 1, ...over.meta },
    syncedAt: over.syncedAt ?? Date.now(),
  });
}
