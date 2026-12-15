/**
 * Test support for the bot-PR pass (`connectors/github-bot-prs.ts`): a fake GitHub behind global
 * fetch, a context with real SQLite, an injected watched list and a counting limiter, and hit
 * builders. Shared by `github-bot-prs.test.ts` and `github-bot-prs.backoff.test.ts`.
 */
import type { Database } from "bun:sqlite";

import type { SyncContext } from "../../sync/types.ts";
import {
  boundTestCapabilities,
  createMemoryIndexDb,
  createStubVault,
  silentSyncContextExtras,
} from "../connector-sync-test-helpers.ts";
import { GITHUB_DOTCOM_BASE } from "../github-api-base.ts";
import { type BotPrRun, runGithubBotPrPass } from "../github-bot-prs.ts";
import { upsertPr } from "../github-sync.ts";

export const MIN = 60_000;
export const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const SEARCH = "https://api.github.com/search/issues?";

/** The fake GitHub: every requested URL in `seen`, every response from `handler`. */
export const gh = {
  seen: [] as string[],
  handler: ((url: string) =>
    url.startsWith(SEARCH) ? search([]) : new Response("{}", { status: 404 })) as (
    url: string,
  ) => Response | Promise<Response>,
};

const realFetch = globalThis.fetch;

/** For `beforeEach`: resets the fake and installs it as global fetch. */
export function installFakeGithub(): void {
  gh.seen = [];
  gh.handler = (url) => (url.startsWith(SEARCH) ? search([]) : new Response("{}", { status: 404 }));
  globalThis.fetch = ((input: unknown) => {
    const url =
      typeof input === "string" ? input : String((input as { url?: string }).url ?? input);
    gh.seen.push(url);
    return Promise.resolve(gh.handler(url));
  }) as unknown as typeof fetch;
}

/** For `afterEach`. */
export function restoreFetch(): void {
  globalThis.fetch = realFetch;
}

export type Log = { level: string; obj: Record<string, unknown>; msg: string };

export function harness(repos: string[], opts: { dropped?: number; tokens?: number } = {}) {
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
      acquire: () => Promise.resolve(undefined),
      tryAcquire: () => {
        if (tokens <= 0) return Promise.resolve(false);
        tokens -= 1;
        return Promise.resolve(true);
      },
      penalise: (_p: string, ms: number) => penalised.push(ms),
    },
    logger: { info: log("info"), warn: log("warn"), error: log("error"), debug: log("debug") },
  } as unknown as SyncContext;
  const run = (prev: BotPrRun[] | null, nowMs = NOW, requestTimeoutMs?: number) =>
    runGithubBotPrPass(ctx, {
      pat: "pat",
      base: GITHUB_DOTCOM_BASE,
      prev,
      nowMs,
      upsertPr,
      ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
    });
  return { db, ctx, logs, penalised, run };
}

export const q = (url: string): string => new URL(url).searchParams.get("q") ?? "";
export const searches = (): string[] => gh.seen.filter((u) => u.startsWith(SEARCH));
export const repoOf = (url: string): string | undefined => /repo:(\S+)/.exec(q(url))?.[1];
export const details = (): string[] =>
  gh.seen.filter((u) => /\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(u));

export function search(items: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) {
  return new Response(
    JSON.stringify({ total_count: items.length, incomplete_results: false, items, ...extra }),
    { status: 200 },
  );
}

export function botHit(repo: string, num: number, extra: Record<string, unknown> = {}) {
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

/** A page of 100 closed hits numbered from `(page - 1) * 100 + 1`, reporting `total`. */
export function fullPage(repo: string, page: number, total: number): Response {
  const items = Array.from({ length: 100 }, (_, i) =>
    botHit(repo, (page - 1) * 100 + i + 1, { state: "closed" }),
  );
  return search(items, { total_count: total });
}

export function meta(db: Database, id: string): Record<string, unknown> {
  const row = db.query("SELECT metadata FROM item WHERE id = ?").get(id) as {
    metadata: string;
  } | null;
  if (row === null) throw new Error(`no item ${id}`);
  return JSON.parse(row.metadata) as Record<string, unknown>;
}

export type Bot = "dependabot" | "renovate";

/** Routes a search by its repo and bot; everything else (detail) to `detail`. */
export function route(
  bySearch: (repo: string, bot: Bot, query: string, page: number) => Response | Promise<Response>,
  detail: (url: string) => Response = () => new Response("{}", { status: 404 }),
): void {
  gh.handler = (url) => {
    if (!url.startsWith(SEARCH)) return detail(url);
    const query = q(url);
    const bot = query.includes("author:app/renovate") ? "renovate" : "dependabot";
    return bySearch(repoOf(url) ?? "", bot, query, Number(new URL(url).searchParams.get("page")));
  };
}

export const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

export const HOUR = 60 * MIN;

/** A time near `NOW` at which the due-order rotation over `n` repos is zero (plain name order). */
export const rotationZero = (n: number): number => Math.floor(NOW / (n * HOUR)) * n * HOUR;
