/**
 * Phase 12 slice 6 (U3, U5, U9): the bot-PR pass inside a real GitHub sync tick (fake GitHub through
 * global fetch, real SQLite, the real watched-repo capability), the bot keys kept by every other PR
 * writer, and the enrichment selector skipping bot PRs.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { upsertIndexedItem } from "../index/item-store.ts";
import type { SyncContext } from "../sync/types.ts";
import { processPullRequestReviewPayload } from "./_lib/github/reviews.ts";
import {
  boundTestCapabilities,
  createMemoryIndexDb,
  createStubVault,
  silentSyncContextExtras,
} from "./connector-sync-test-helpers.ts";
import {
  createGithubSyncable,
  processEvent,
  selectPrEnrichCandidates,
  upsertPr,
} from "./github-sync.ts";
import { decodeCursor } from "./github-sync-cursor.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";

const ENSURE_MCP = { ensureGithubMcpRunning: async (): Promise<void> => {} };
const SNAPSHOT_QUERIES = new Set([
  "is:open is:issue assignee:@me",
  "is:open is:pr review-requested:@me",
  "is:open is:pr author:@me",
]);

const realFetch = globalThis.fetch;
let seen: string[] = [];
let handler: (url: string) => Response;

beforeEach(() => {
  seen = [];
  globalThis.fetch = ((input: unknown) => {
    const url =
      typeof input === "string" ? input : String((input as { url?: string }).url ?? input);
    seen.push(url);
    return Promise.resolve(handler(url));
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function setup(vaultExtra: Record<string, string> = {}) {
  const db = createMemoryIndexDb();
  const vault = createStubVault({ "github.pat": "pat-test", ...vaultExtra });
  const ctx = {
    ...silentSyncContextExtras(),
    ...boundTestCapabilities(db, vault, "github"),
  } as unknown as SyncContext;
  // A Backstage Component naming o/r: the real `githubWatchedRepos` reads it. (Not a declared service,
  // whose first repo-file pass would spend the limiter's burst before this pass.)
  upsertIndexedItem(db, {
    service: "backstage",
    type: "catalog_entity",
    externalId: "component:default/payments",
    title: "payments",
    bodyPreview: "",
    url: null,
    canonicalUrl: null,
    modifiedAt: 1,
    metadata: { kind: "Component", repos: ["github:o/r"] },
    syncedAt: 1,
  });
  return { db, ctx };
}

const cursor = (): string =>
  encodeNimbusJsonCursor("nimbus-ghub1:", { etag: '"e1"', login: "octo", reviewsAt: Date.now() });

const query = (url: string): string => new URL(url).searchParams.get("q") ?? "";
const isBotSearch = (url: string): boolean =>
  url.includes("/search/issues?") && query(url).includes("author:app/");
const isSnapshotSearch = (url: string): boolean =>
  url.includes("/search/issues?") && SNAPSHOT_QUERIES.has(query(url));

const search = (items: unknown[]): Response =>
  new Response(JSON.stringify({ total_count: items.length, incomplete_results: false, items }), {
    status: 200,
  });

function pr(num: number, login: string, extra: Record<string, unknown> = {}) {
  return {
    number: num,
    title: "Bump lodash from 4.17.20 to 4.17.21",
    body: "Bumps [lodash](https://github.com/lodash/lodash) from 4.17.20 to 4.17.21.",
    html_url: `https://github.com/o/r/pull/${String(num)}`,
    repository_url: "https://api.github.com/repos/o/r",
    state: "open",
    user: { login },
    labels: [],
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-02T00:00:00Z",
    pull_request: { url: "x" },
    ...extra,
  };
}

/** Events (etag `"e2"`), snapshot searches by `snapshot`, bot searches by `bot`, details by `detail`. */
function route(opts: {
  snapshot?: (q: string) => Response;
  bot?: (q: string) => Response;
  detail?: (url: string) => Response;
}): void {
  handler = (url) => {
    if (url.includes("/events")) return new Response("[]", { headers: { etag: '"e2"' } });
    if (isBotSearch(url)) return opts.bot?.(query(url)) ?? search([]);
    if (isSnapshotSearch(url)) return opts.snapshot?.(query(url)) ?? search([]);
    return opts.detail?.(url) ?? new Response("{}", { status: 404 });
  };
}

function meta(db: Database, id: string): Record<string, unknown> {
  const row = db.query("SELECT metadata FROM item WHERE id = ?").get(id) as { metadata: string };
  return JSON.parse(row.metadata) as Record<string, unknown>;
}

describe("the bot-PR pass inside a GitHub sync tick", () => {
  test("runs after the snapshot searches and writes its state to the cursor", async () => {
    const { ctx } = setup();
    route({});
    const before = Date.now();
    const out = await createGithubSyncable(ENSURE_MCP).sync(ctx, cursor());
    const firstBot = seen.findIndex(isBotSearch);
    const lastSnapshot = seen.findLastIndex(isSnapshotSearch);
    expect(seen.filter(isSnapshotSearch)).toHaveLength(3);
    expect(seen.filter(isBotSearch)).toHaveLength(4);
    expect(firstBot).toBeGreaterThan(lastSnapshot);
    const botPrs = decodeCursor(out.cursor)?.botPrs ?? [];
    expect(botPrs.map(([r]) => r)).toEqual(["o/r"]);
    expect(botPrs[0]?.[1]).toBeGreaterThanOrEqual(before);
  });

  test("a rate limit in the pass keeps the tick's etag and snapshot results", async () => {
    const { db, ctx } = setup();
    route({
      snapshot: (q) => (q === "is:open is:pr author:@me" ? search([pr(7, "octo")]) : search([])),
      bot: () => new Response("{}", { status: 429, headers: { "retry-after": "60" } }),
    });
    const out = await createGithubSyncable(ENSURE_MCP).sync(ctx, cursor());
    const c = decodeCursor(out.cursor);
    expect(c?.etag).toBe('"e2"');
    expect(c?.snapAt).not.toBeNull();
    expect(c?.botPrs).toBeNull();
    const snap = db
      .query("SELECT COUNT(*) AS n FROM work_snapshot WHERE relation = 'authored_open'")
      .get();
    expect(snap).toEqual({ n: 1 });
  });

  test("against a GHES base every search and detail request goes to that instance", async () => {
    const { db, ctx } = setup({ "github.api_base": "https://ghe.example.com" });
    route({
      bot: (q) =>
        q.includes("dependabot") && q.includes("is:open") ? search([pr(4, "x")]) : search([]),
      detail: (url) =>
        url.endsWith("/repos/o/r/pulls/4")
          ? new Response(JSON.stringify({ ...pr(4, "x"), head: { ref: "b", sha: "abc" } }))
          : new Response("{}", { status: 404 }),
    });
    await createGithubSyncable(ENSURE_MCP).sync(ctx, cursor());
    expect(seen.filter(isBotSearch)).toHaveLength(4);
    expect(seen).toContain("https://ghe.example.com/api/v3/repos/o/r/pulls/4");
    for (const u of seen) {
      expect(new URL(u).origin).toBe("https://ghe.example.com");
      expect(u).not.toContain("api.github.com");
    }
    expect(meta(db, "github:o/r#4")["head_sha"]).toBe("abc");
  });

  test("a PR the user's snapshot and the bot search both return stays one item, with the bot keys", async () => {
    const { db, ctx } = setup();
    route({
      snapshot: (q) => (q === "is:open is:pr author:@me" ? search([pr(5, "octo")]) : search([])),
      bot: (q) =>
        q.includes("dependabot") && q.includes("is:open") ? search([pr(5, "octo")]) : search([]),
    });
    await createGithubSyncable(ENSURE_MCP).sync(ctx, cursor());
    expect(db.query("SELECT COUNT(*) AS n FROM item WHERE type = 'pr'").get()).toEqual({ n: 1 });
    expect(meta(db, "github:o/r#5")["bot_pr"]).toBe("dependabot");
  });
});

const BOT_KEYS = {
  bot_pr: "renovate",
  bot_pr_kind: "maintenance",
  dependency_bumps: [{ bot: "renovate", package: "x", to: "2" }],
  head_sha: "deadbeef",
  head_sha_updated_at_ms: 1_700_000_000_000,
} as const;

describe("the bot keys survive every other PR writer (G3)", () => {
  test("an events upsert, a review upsert and a detail upsert keep all five keys", () => {
    const { db, ctx } = setup();
    upsertPr(ctx, "o/r", pr(6, "renovate[bot]"), 1, undefined, BOT_KEYS);
    const keep = (): void => {
      const m = meta(db, "github:o/r#6");
      for (const [k, v] of Object.entries(BOT_KEYS)) expect(m[k]).toEqual(v);
    };
    keep();
    const ev = {
      type: "PullRequestEvent",
      repo: { name: "o/r" },
      payload: { pull_request: { number: 6, state: "open" } },
    };
    expect(processEvent(ctx, ev, 2)).toBe(true);
    keep();
    const review = {
      review: { id: 1, state: "approved", user: { login: "octo" } },
      pull_request: { number: 6 },
    };
    processPullRequestReviewPayload(ctx, "o/r", review, 3, upsertPr);
    keep();
    upsertPr(
      ctx,
      "o/r",
      { ...pr(6, "renovate[bot]"), additions: 1, deletions: 1, merged: false },
      4,
    );
    keep();
  });

  test("extra reaches metadata only with the bot keys, never over or beside a canonical key", () => {
    const { db, ctx } = setup();
    upsertPr(ctx, "o/r", pr(8, "x"), 1, undefined, {
      state: "merged",
      repo: "evil/x",
      merged_at: 5,
      anything: "else",
      bot_pr: "dependabot",
    });
    const m = meta(db, "github:o/r#8");
    expect([m["state"], m["repo"], m["bot_pr"]]).toEqual(["open", "o/r", "dependabot"]);
    expect(["merged_at" in m, "anything" in m]).toEqual([false, false]);
  });

  test("fetchOne still uses the caller's URL, not the API's html_url", async () => {
    const { db, ctx } = setup();
    route({
      detail: () =>
        new Response(
          JSON.stringify(pr(42, "x", { html_url: "https://github.com/o/renamed/pull/42" })),
        ),
    });
    await createGithubSyncable(ENSURE_MCP).fetchOne?.(ctx, "https://github.com/o/r/pull/42");
    const row = db.query("SELECT url FROM item WHERE id = 'github:o/r#42'").get();
    expect(row).toEqual({ url: "https://github.com/o/r/pull/42" });
  });
});

describe("enrichment skips bot PRs (U9)", () => {
  test("no bot PR is a candidate, and a malformed-JSON row does not break the selector", () => {
    const { db, ctx } = setup();
    upsertPr(ctx, "o/r", pr(1, "dependabot[bot]"), 1, undefined, { bot_pr: "dependabot" });
    upsertPr(ctx, "o/r", pr(2, "octo"), 2);
    upsertIndexedItem(db, {
      service: "github",
      type: "pr",
      externalId: "o/r#3",
      title: "PR #3",
      bodyPreview: "",
      url: "https://github.com/o/r/pull/3",
      canonicalUrl: null,
      modifiedAt: 3,
      metadata: {},
      syncedAt: 3,
    });
    db.run("UPDATE item SET metadata = '{not json' WHERE id = 'github:o/r#3'");
    const ids = selectPrEnrichCandidates(db, 10, "https://github.com").map((c) => c.externalId);
    expect(ids).toEqual(["o/r#2", "o/r#3"]);
  });
});
