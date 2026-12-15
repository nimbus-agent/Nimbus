/**
 * Phase 12 slice 6 (U3, U4, U5, U8): the dependency-bot PR pass, called directly with a fake GitHub
 * (global fetch) and real SQLite. The sync-level wiring (order, etag, GHES, carried keys) is in
 * `github-bot-prs.sync.test.ts`.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { type SyncContext, UnauthenticatedError } from "../sync/types.ts";
import {
  boundTestCapabilities,
  createMemoryIndexDb,
  createStubVault,
  silentSyncContextExtras,
} from "./connector-sync-test-helpers.ts";
import { GITHUB_DOTCOM_BASE } from "./github-api-base.ts";
import { type BotPrRun, runGithubBotPrPass } from "./github-bot-prs.ts";
import { upsertPr } from "./github-sync.ts";
import { decodeCursor, encodeCursor } from "./github-sync-cursor.ts";

const MIN = 60_000;
const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const SEARCH = "https://api.github.com/search/issues?";

const realFetch = globalThis.fetch;
let seen: string[] = [];
let handler: (url: string) => Response;

beforeEach(() => {
  seen = [];
  handler = (url) => (url.startsWith(SEARCH) ? search([]) : new Response("{}", { status: 404 }));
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

type Log = { level: string; obj: Record<string, unknown>; msg: string };

function harness(repos: string[], opts: { dropped?: number; tokens?: number } = {}) {
  const db = createMemoryIndexDb();
  const logs: Log[] = [];
  const log = (level: string) => (obj: unknown, msg?: string) =>
    logs.push({ level, obj: obj as Record<string, unknown>, msg: msg ?? "" });
  let tokens = opts.tokens ?? Number.POSITIVE_INFINITY;
  const penalised: number[] = [];
  const ctx = {
    ...silentSyncContextExtras(),
    ...boundTestCapabilities(db, createStubVault({}), "github"),
    githubWatchedRepos: () => ({ repos, dropped: opts.dropped ?? 0 }),
    rateLimiter: {
      acquire: async () => undefined,
      tryAcquire: async () => {
        if (tokens <= 0) return false;
        tokens -= 1;
        return true;
      },
      penalise: (_p: string, ms: number) => penalised.push(ms),
    },
    logger: { info: log("info"), warn: log("warn"), error: log("error"), debug: log("debug") },
  } as unknown as SyncContext;
  const run = (prev: BotPrRun[] | null, nowMs = NOW) =>
    runGithubBotPrPass(ctx, { pat: "pat", base: GITHUB_DOTCOM_BASE, prev, nowMs, upsertPr });
  return { db, ctx, logs, penalised, run };
}

const searches = (): string[] => seen.filter((u) => u.startsWith(SEARCH));
const q = (url: string): string => new URL(url).searchParams.get("q") ?? "";
const details = (): string[] => seen.filter((u) => /\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(u));

function search(items: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) {
  return new Response(
    JSON.stringify({ total_count: items.length, incomplete_results: false, items, ...extra }),
    { status: 200 },
  );
}

function botHit(repo: string, num: number, extra: Record<string, unknown> = {}) {
  return {
    number: num,
    title: "Bump lodash from 4.17.20 to 4.17.21",
    body: "Bumps [lodash](https://github.com/lodash/lodash) from 4.17.20 to 4.17.21.",
    html_url: `https://github.com/${repo}/pull/${String(num)}`,
    repository_url: `https://api.github.com/repos/${repo}`,
    state: "open",
    user: { login: "dependabot[bot]" },
    labels: [{ name: "dependencies" }, { name: "javascript" }],
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-02T00:00:00Z",
    pull_request: { url: "x", merged_at: null },
    ...extra,
  };
}

function meta(db: Database, id: string): Record<string, unknown> {
  const row = db.query("SELECT metadata FROM item WHERE id = ?").get(id) as {
    metadata: string;
  } | null;
  if (row === null) throw new Error(`no item ${id}`);
  return JSON.parse(row.metadata) as Record<string, unknown>;
}

/** Routes a search by its bot and repo; everything else (detail) to `detail`. */
function route(
  bySearch: (repo: string, bot: "dependabot" | "renovate", query: string, page: number) => Response,
  detail: (url: string) => Response = () => new Response("{}", { status: 404 }),
): void {
  handler = (url) => {
    if (!url.startsWith(SEARCH)) return detail(url);
    const query = q(url);
    const repo = /repo:(\S+)/.exec(query)?.[1] ?? "";
    const bot = query.includes("author:app/renovate") ? "renovate" : "dependabot";
    return bySearch(repo, bot, query, Number(new URL(url).searchParams.get("page")));
  };
}

const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

describe("bot-PR pass: queries and cadence", () => {
  test("a first run issues the open and the year-of-closed search per bot, with the exact queries", async () => {
    const { run } = harness(["o/r"]);
    const out = await run(null);
    expect(searches().map(q)).toEqual([
      "repo:o/r is:pr is:open author:app/dependabot",
      "repo:o/r is:pr is:closed author:app/dependabot closed:>=2025-12-15",
      "repo:o/r is:pr is:open author:app/renovate",
      "repo:o/r is:pr is:closed author:app/renovate closed:>=2025-12-15",
    ]);
    for (const u of searches()) {
      const p = new URL(u).searchParams;
      expect([p.get("sort"), p.get("order"), p.get("per_page"), p.get("page")]).toEqual([
        "updated",
        "desc",
        "100",
        "1",
      ]);
    }
    expect(out).toEqual([["o/r", NOW]]);
  });

  test("a later run issues one updated:>= search per bot, ten minutes before the last run", async () => {
    const { run } = harness(["o/r"]);
    const last = NOW - 61 * MIN;
    const out = await run([["o/r", last]]);
    expect(searches().map(q)).toEqual([
      `repo:o/r is:pr author:app/dependabot updated:>=${iso(last - 10 * MIN)}`,
      `repo:o/r is:pr author:app/renovate updated:>=${iso(last - 10 * MIN)}`,
    ]);
    expect(out).toEqual([["o/r", NOW]]);
  });

  test("a repo run less than 60 minutes ago is not due", async () => {
    const { run } = harness(["o/r"]);
    const out = await run([["o/r", NOW - 59 * MIN]]);
    expect(seen).toEqual([]);
    expect(out).toEqual([["o/r", NOW - 59 * MIN]]);
  });

  test("the 6-search cap: one first-run repo completes and a second stays due", async () => {
    const { run } = harness(["a/one", "b/two"]);
    const out = await run(null);
    expect(searches().length).toBeLessThanOrEqual(6);
    expect(searches().every((u) => q(u).startsWith("repo:a/one "))).toBe(true);
    expect(out).toEqual([["a/one", NOW]]);
  });

  test("the 6-search cap: the three oldest later-run repos complete and the newest stays due", async () => {
    const { run } = harness(["a/a", "b/b", "c/c", "d/d"]);
    const prev: BotPrRun[] = [
      ["a/a", NOW - 70 * MIN],
      ["b/b", NOW - 200 * MIN],
      ["c/c", NOW - 90 * MIN],
      ["d/d", NOW - 300 * MIN],
    ];
    const out = await run(prev);
    expect(searches()).toHaveLength(6);
    expect([...new Set(searches().map((u) => /repo:(\S+)/.exec(q(u))?.[1]))]).toEqual([
      "d/d",
      "b/b",
      "c/c",
    ]);
    expect(new Map(out)).toEqual(
      new Map([
        ["a/a", NOW - 70 * MIN],
        ["b/b", NOW],
        ["c/c", NOW],
        ["d/d", NOW],
      ]),
    );
  });

  test("the state is pruned to the watched set and round-trips through the cursor", async () => {
    const { run } = harness(["o/r"]);
    const out = await run([
      ["o/r", NOW - 5 * MIN],
      ["gone/repo", NOW - 5 * MIN],
    ]);
    expect(out).toEqual([["o/r", NOW - 5 * MIN]]);
    const base = { etag: "e", login: "octo", snapAt: null, reviewsAt: null, openPrs: null };
    expect(decodeCursor(encodeCursor({ ...base, botPrs: out }))?.botPrs).toEqual(out);
    // An older cursor without the field decodes, and an empty state is not written.
    expect(decodeCursor(encodeCursor({ ...base, botPrs: null }))?.botPrs).toBeNull();
    expect(encodeCursor({ ...base, botPrs: [] })).toBe(encodeCursor({ ...base, botPrs: null }));
  });

  test("more watched repos than the cap warns once with the dropped count", async () => {
    const { run, logs } = harness([], { dropped: 3 });
    await run(null);
    expect(logs.filter((l) => l.level === "warn").map((l) => l.obj["dropped"])).toEqual([3]);
  });
});

describe("bot-PR pass: paging, failures and limits", () => {
  test("a full page is followed to at most three pages, and more is logged as capped", async () => {
    const { run, logs } = harness(["o/r"]);
    route((_repo, bot, _q, page) => {
      if (bot === "renovate") return search([]);
      const items = Array.from({ length: 100 }, (_, i) =>
        botHit("o/r", (page - 1) * 100 + i + 1, { state: "closed" }),
      );
      return search(items, { total_count: 450 });
    });
    const out = await run([["o/r", NOW - 2 * 60 * MIN]]);
    const pages = searches()
      .filter((u) => q(u).includes("dependabot"))
      .map((u) => new URL(u).searchParams.get("page"));
    expect(pages).toEqual(["1", "2", "3"]);
    expect(logs.some((l) => l.obj["capped"] === true && l.obj["repo"] === "o/r")).toBe(true);
    expect(out).toEqual([["o/r", NOW]]);
  });

  test("incomplete_results and a non-ok page each leave lastRun; the next repo still runs", async () => {
    const { run } = harness(["a/a", "b/b", "c/c"]);
    route((repo) => {
      if (repo === "a/a") return search([], { incomplete_results: true });
      if (repo === "b/b") return new Response("boom", { status: 502 });
      return search([]);
    });
    const prev: BotPrRun[] = [
      ["a/a", NOW - 300 * MIN],
      ["b/b", NOW - 200 * MIN],
      ["c/c", NOW - 100 * MIN],
    ];
    const out = await run(prev);
    expect(new Map(out)).toEqual(
      new Map([
        ["a/a", NOW - 300 * MIN],
        ["b/b", NOW - 200 * MIN],
        ["c/c", NOW],
      ]),
    );
  });

  test("a tryAcquire miss ends the pass with the repo still due", async () => {
    const { run } = harness(["o/r"], { tokens: 1 });
    const out = await run(null);
    expect(searches()).toHaveLength(1);
    expect(out).toEqual([]);
  });

  test("a 403 rate limit aborts the loop but keeps repos completed before it", async () => {
    const { run, penalised } = harness(["a/a", "b/b"]);
    route((repo) =>
      repo === "b/b"
        ? new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0" } })
        : search([]),
    );
    const out = await run([
      ["a/a", NOW - 300 * MIN],
      ["b/b", NOW - 200 * MIN],
    ]);
    expect(new Map(out)).toEqual(
      new Map([
        ["a/a", NOW],
        ["b/b", NOW - 200 * MIN],
      ]),
    );
    expect(searches()).toHaveLength(3);
    expect(penalised).toHaveLength(1);
  });

  test("a 401 is rethrown; an unexpected error is warned and the state returned", async () => {
    const a = harness(["o/r"]);
    route(() => new Response("{}", { status: 401 }));
    await expect(a.run(null)).rejects.toBeInstanceOf(UnauthenticatedError);
    const b = harness(["o/r"]);
    handler = () => {
      throw new TypeError("network down");
    };
    const out = await b.run([["o/r", NOW - 90 * MIN]]);
    expect(out).toEqual([["o/r", NOW - 90 * MIN]]);
    expect(b.logs.some((l) => l.level === "warn" && String(l.obj["err"]).includes("network"))).toBe(
      true,
    );
  });
});

describe("bot-PR pass: items and the detail fetch", () => {
  test("items carry bot_pr and dependency_bumps; a Renovate onboarding PR is maintenance", async () => {
    const { db, run } = harness(["o/r"]);
    route((_repo, bot, query) => {
      if (!query.includes("is:open")) return search([]);
      return bot === "dependabot"
        ? search([botHit("o/r", 1, { state: "closed" })])
        : search([
            botHit("o/r", 2, {
              state: "closed",
              title: "Configure Renovate",
              body: "Welcome to Renovate!",
              user: { login: "renovate[bot]" },
            }),
          ]);
    });
    await run(null);
    const dep = meta(db, "github:o/r#1");
    expect(dep["bot_pr"]).toBe("dependabot");
    expect(dep["dependency_bumps"]).toEqual([
      expect.objectContaining({ package: "lodash", from: "4.17.20", to: "4.17.21" }),
    ]);
    expect(dep["bot_pr_kind"]).toBeUndefined();
    const onboarding = meta(db, "github:o/r#2");
    expect(onboarding["bot_pr"]).toBe("renovate");
    expect(onboarding["bot_pr_kind"]).toBe("maintenance");
    expect(onboarding["dependency_bumps"]).toBeUndefined();
  });

  test("a Search-API merged hit is stored merged with its merged_at", async () => {
    const { db, run } = harness(["o/r"]);
    route((_r, bot, query) =>
      bot === "dependabot" && query.includes("is:closed")
        ? search([
            botHit("o/r", 3, {
              state: "closed",
              pull_request: { url: "x", merged_at: "2026-12-03T00:00:00Z" },
            }),
          ])
        : search([]),
    );
    await run(null);
    const m = meta(db, "github:o/r#3");
    expect(m["state"]).toBe("merged");
    expect(m["merged_at"]).toBe(Date.parse("2026-12-03T00:00:00Z"));
  });

  test("an open PR is detail-fetched once, again only when updated_at advances, never when closed", async () => {
    const { db, run } = harness(["o/r"]);
    let updated = "2026-12-02T00:00:00Z";
    route(
      (_r, bot, query) =>
        bot !== "dependabot" || query.includes("is:closed")
          ? search(query.includes("is:closed") ? [botHit("o/r", 9, { state: "closed" })] : [])
          : search([botHit("o/r", 4, { updated_at: updated })]),
      (url) =>
        url.endsWith("/repos/o/r/pulls/4")
          ? new Response(
              JSON.stringify({
                ...botHit("o/r", 4, { updated_at: updated }),
                head: { ref: "dependabot/npm_and_yarn/lodash-4.17.21", sha: `sha-${updated}` },
              }),
              { status: 200 },
            )
          : new Response("{}", { status: 404 }),
    );
    await run(null);
    expect(details()).toEqual(["https://api.github.com/repos/o/r/pulls/4"]);
    const m = meta(db, "github:o/r#4");
    expect(m["head_sha"]).toBe("sha-2026-12-02T00:00:00Z");
    expect(m["head_sha_updated_at_ms"]).toBe(Date.parse(updated));
    expect(m["dependency_bumps"]).toEqual([expect.objectContaining({ ecosystem: "npm" })]);

    // A later run (the updated:>= search returns the same PR, unchanged): no detail fetch.
    seen = [];
    await run([["o/r", NOW]], NOW + 61 * MIN);
    expect(details()).toEqual([]);

    updated = "2026-12-16T00:00:00Z";
    seen = [];
    await run([["o/r", NOW]], NOW + 61 * MIN);
    expect(details()).toEqual(["https://api.github.com/repos/o/r/pulls/4"]);
    expect(meta(db, "github:o/r#4")["head_sha"]).toBe("sha-2026-12-16T00:00:00Z");
  });

  test("at most 10 detail fetches per tick; the repo stays due until every open PR has one", async () => {
    const { run } = harness(["o/r"]);
    const open = Array.from({ length: 12 }, (_, i) => botHit("o/r", i + 1));
    route(
      (_r, bot, query) =>
        bot === "dependabot" && query.includes("is:open") ? search(open) : search([]),
      (url) => {
        const num = Number(url.slice(url.lastIndexOf("/") + 1));
        return new Response(
          JSON.stringify({ ...botHit("o/r", num), head: { ref: "x", sha: `s${String(num)}` } }),
          { status: 200 },
        );
      },
    );
    expect(await run(null)).toEqual([]);
    expect(details()).toHaveLength(10);
    seen = [];
    expect(await run(null)).toEqual([["o/r", NOW]]);
    expect(details()).toEqual([
      "https://api.github.com/repos/o/r/pulls/11",
      "https://api.github.com/repos/o/r/pulls/12",
    ]);
  });

  test("a hit from another repository is not written", async () => {
    const { db, run } = harness(["o/r"]);
    route((_r, bot, query) =>
      bot === "dependabot" && query.includes("is:open")
        ? search([botHit("evil/other", 5, { state: "closed" })])
        : search([]),
    );
    await run(null);
    expect(db.query("SELECT COUNT(*) AS n FROM item").get()).toEqual({ n: 0 });
  });
});
