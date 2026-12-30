/**
 * GitHub's three alert lists behind a `fetch`: filtered, sorted and paged as GitHub does it, each list and each alert
 * with an answer of its own if a test wants one. With a context on real SQLite. Test support.
 */
import type { Database } from "bun:sqlite";
import { openMigratedMemoryDb } from "../../../index/migrated-db-template.ts";
import type { SyncContext } from "../../../sync/types.ts";
import { createStubVault, syncTestContext } from "../../connector-sync-test-helpers.ts";
import { createGithubSecuritySyncable } from "../../github-security-sync.ts";
import type { AlertList } from "../alert-mapping.ts";
import type { RawAlert } from "./alerts.ts";

export const NOW = Date.parse("2026-12-30T08:00:00Z");
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const iso = (ms: number): string => new Date(ms).toISOString();

const LIST_OF: Readonly<Record<string, AlertList>> = {
  dependabot: "dependabot",
  "code-scanning": "code",
  "secret-scanning": "secret",
};

const changedAt = (a: RawAlert): string => String(a["updated_at"] ?? a["created_at"] ?? "");

export type LogLine = { readonly level: string; readonly args: readonly unknown[] };

export class FakeGithub {
  /** By `<repo in lower case> <list>`, in the order GitHub made them. */
  readonly alerts = new Map<string, RawAlert[]>();
  /** In place of a list, of one of its pages or of one alert: `acme/api code`, `acme/api code changed 1`, `acme/api code 4`. */
  readonly answers = new Map<string, () => Response | Promise<Response>>();
  readonly seen: string[] = [];
  /** Every address asked for, over all runs. */
  readonly addresses: URL[] = [];

  set(repo: string, list: AlertList, alerts: RawAlert[]): void {
    this.alerts.set(`${repo.toLowerCase()} ${list}`, alerts);
  }

  readonly fetch = (async (input: string): Promise<Response> => {
    const url = new URL(input);
    this.addresses.push(url);
    const m = /\/repos\/([^/]+\/[^/]+)\/([a-z-]+)\/alerts(?:\/(\d+))?$/.exec(url.pathname);
    const list = LIST_OF[m?.[2] ?? ""];
    if (m === null || list === undefined) throw new Error("not an alert address");
    const key = `${(m[1] ?? "").toLowerCase()} ${list}`;
    const number = m[3];
    const name = number === undefined ? key : `${key} ${number}`;
    const seen = number === undefined ? `${key} ${this.mode(url)}` : name;
    this.seen.push(seen);
    const own = this.answers.get(name) ?? this.answers.get(seen);
    if (own !== undefined) return own();
    const all = this.alerts.get(key) ?? [];
    if (number === undefined) return this.page(url, all);
    const one = all.find((a) => a["number"] === Number(number));
    return one === undefined ? refusal(404, "Not Found") : Response.json(one);
  }) as unknown as typeof fetch;

  private mode(url: URL): string {
    const page = url.searchParams.get("page") ?? "1";
    return `${url.searchParams.get("state") ?? "changed"} ${page}`;
  }

  private page(url: URL, all: readonly RawAlert[]): Response {
    const state = url.searchParams.get("state");
    const wanted = state === null ? all : all.filter((a) => a["state"] === state);
    const sorted =
      url.searchParams.get("sort") === "updated"
        ? wanted.toSorted((a, b) => (changedAt(a) < changedAt(b) ? 1 : -1))
        : wanted;
    const size = Number(url.searchParams.get("per_page"));
    const page = Number(url.searchParams.get("page") ?? "1");
    const next = new URL(url);
    next.searchParams.set("page", String(page + 1));
    const more = sorted.length > page * size;
    return Response.json(sorted.slice((page - 1) * size, page * size), {
      headers: more ? { link: `<${next.toString()}>; rel="next"` } : {},
    });
  }
}

export function refusal(
  status: number,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return Response.json(
    { message },
    { status, headers: { "x-ratelimit-remaining": "4000", ...headers } },
  );
}

export type World = ReturnType<typeof world>;

/** One gateway with a database, a clock and the repositories it watches. Its cursor is kept between runs. */
export function world(
  repos: readonly string[],
  opts: { readonly secrets?: Record<string, string>; readonly waitBudgetMs?: number } = {},
) {
  const db: Database = openMigratedMemoryDb();
  const github = new FakeGithub();
  const logs: LogLine[] = [];
  const secrets = opts.secrets ?? { "github.pat": "stored-token" };
  const state = {
    now: NOW,
    cursor: null as string | null,
    watched: { repos, dropped: 0 },
    forced: false,
    acquire: (_signal: AbortSignal | undefined): Promise<void> => Promise.resolve(),
  };
  const log =
    (level: string) =>
    (...args: unknown[]): void => {
      logs.push({ level, args });
    };
  const syncable = createGithubSecuritySyncable({
    now: () => state.now,
    fetchImpl: github.fetch,
    timeoutMs: 1000,
    ...(opts.waitBudgetMs === undefined ? {} : { waitBudgetMs: opts.waitBudgetMs }),
  });
  const run = async () => {
    const base = syncTestContext(db, createStubVault(secrets), "github_security");
    const ctx = {
      ...base,
      forced: state.forced,
      githubWatchedRepos: () => state.watched,
      rateLimiter: {
        acquire: (_provider: string, _tokens: number, signal?: AbortSignal) =>
          state.acquire(signal),
        penalise: () => {},
      },
      logger: { info: log("info"), warn: log("warn"), error: log("error"), debug: log("debug") },
    } as unknown as SyncContext;
    github.seen.length = 0;
    const result = await syncable.sync(ctx, state.cursor);
    state.cursor = result.cursor;
    return result;
  };
  const items = (): { id: string; state: unknown }[] =>
    (
      db
        .query(
          "SELECT external_id, metadata FROM item WHERE service = 'github_security' ORDER BY external_id",
        )
        .all() as { external_id: string; metadata: string }[]
    ).map((r) => ({
      id: r.external_id,
      state: (JSON.parse(r.metadata) as Record<string, unknown>)["state"],
    }));
  return { db, github, logs, state, run, items };
}
