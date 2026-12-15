/**
 * Phase 12 slice 6 (U3, U4, U5, U8): index the Dependabot and Renovate PRs of the repos the GitHub
 * sync watches (`ctx.githubWatchedRepos()`). Called from `github-sync.ts` after the snapshot searches
 * and the review pass, on both tick exits, so the user's own searches always run first.
 *
 * Best effort, in two layers: inside the pass a rate limit throws `RateLimitError` (through
 * `throwGithubRateLimitErrorIfApplicable`, which penalises the shared limiter) and aborts the loop; the
 * entry point catches it and returns the state with every repo completed earlier in the tick already
 * advanced, so the tick's events etag and snapshot results are kept. A 401 is rethrown; anything else
 * is warned. Requests go only to the configured host's `restRoot`, through `fetchSameOriginOnly`.
 *
 * Bounds: a repo is due 60 minutes after its last completed run; at most 6 search requests (pages
 * included) and 10 detail requests per tick; at most 3 pages of 100 per search (more is `capped`).
 */
import { itemPrimaryKey } from "../index/item-store.ts";
import { RateLimitError, type SyncContext, UnauthenticatedError } from "../sync/types.ts";
import { githubPrExternalId } from "./_lib/github/ids.ts";
import type { ValidGithubBase } from "./github-api-base.ts";
import { type BotName, parseBotPr } from "./github-bot-pr-parse.ts";
import { repoFullFromRepositoryUrl } from "./github-issue-meta.ts";
import {
  buildGithubEventHeaders,
  pullDetailUrl,
  throwGithubRateLimitErrorIfApplicable,
} from "./github-rest-support.ts";
import type { BotPrRun } from "./github-sync-cursor.ts";
import { canonicalEpochMs } from "./pr-meta.ts";
import { fetchSameOriginOnly } from "./same-origin-fetch.ts";
import { asRecord, numberField, stringField } from "./unknown-record.ts";

export type { BotPrRun } from "./github-sync-cursor.ts";

const SERVICE_ID = "github";
const MIN_MS = 60_000;
export const BOT_PR_RUN_INTERVAL_MS = 60 * MIN_MS;
export const MAX_BOT_PR_SEARCHES_PER_TICK = 6;
export const MAX_BOT_PR_DETAILS_PER_TICK = 10;
export const MAX_BOT_PR_SEARCH_PAGES = 3;
const SEARCH_PAGE_SIZE = 100;
const FIRST_RUN_HISTORY_MS = 365 * 24 * 60 * MIN_MS;
const LATER_RUN_OVERLAP_MS = 10 * MIN_MS;

/** The pass's metadata keys; `github-sync.ts` carries them through every other PR writer. */
export const BOT_PR_KEYS = [
  "bot_pr",
  "bot_pr_kind",
  "dependency_bumps",
  "head_sha",
  "head_sha_updated_at_ms",
] as const;

const BOTS: readonly { readonly bot: BotName; readonly author: string }[] = [
  { bot: "dependabot", author: "author:app/dependabot" },
  { bot: "renovate", author: "author:app/renovate" },
];

/** `github-sync.ts`'s `upsertPr`, injected (this module must not import the sync: a cycle). */
export type UpsertPrFn = (
  ctx: SyncContext,
  repoFull: string,
  pr: Record<string, unknown>,
  now: number,
  webUrl?: string,
  extra?: Readonly<Record<string, unknown>>,
) => void;

export interface BotPrPassInput {
  readonly pat: string;
  readonly base: ValidGithubBase;
  /** The cursor's `botPrs`; `null` when it has none. */
  readonly prev: readonly BotPrRun[] | null;
  readonly upsertPr: UpsertPrFn;
  /** Absent is `Date.now()`. */
  readonly nowMs?: number;
}

interface Run {
  readonly ctx: SyncContext;
  readonly input: BotPrPassInput;
  readonly nowMs: number;
  readonly budget: { searches: number; details: number };
}

/** An open bot PR whose head SHA is missing or older than the hit. */
interface DetailNeed {
  readonly repoFull: string;
  readonly num: number;
  readonly bot: BotName;
}

/** `advanced`: the run completed; `failed`: this repo stays due, the next runs; `stop`: the pass ends. */
type Outcome = "advanced" | "failed" | "stop";

/** Never throws a rate limit: see the module comment. Returns the new state, pruned to the watched set. */
export async function runGithubBotPrPass(
  ctx: SyncContext,
  input: BotPrPassInput,
): Promise<BotPrRun[] | null> {
  const nowMs = input.nowMs ?? Date.now();
  let watched: readonly string[];
  try {
    const w = ctx.githubWatchedRepos();
    watched = w.repos;
    if (w.dropped > 0) {
      ctx.logger.warn(
        { service: SERVICE_ID, dropped: w.dropped },
        "github: more watched repos than the bot-PR pass reads; the rest are skipped",
      );
    }
  } catch (err) {
    ctx.logger.warn({ service: SERVICE_ID, err: String(err) }, "bot-PR pass failed (non-fatal)");
    return input.prev === null ? null : [...input.prev];
  }
  const lastByKey = new Map((input.prev ?? []).map(([r, at]) => [r.toLowerCase(), at]));
  const state = new Map<string, BotPrRun>();
  for (const repo of watched) {
    const at = lastByKey.get(repo.toLowerCase());
    if (at !== undefined) state.set(repo, [repo, at]);
  }
  const run: Run = {
    ctx,
    input,
    nowMs,
    budget: { searches: MAX_BOT_PR_SEARCHES_PER_TICK, details: MAX_BOT_PR_DETAILS_PER_TICK },
  };
  try {
    for (const repo of dueRepos(watched, state, nowMs)) {
      const outcome = await runRepo(run, repo, state.get(repo)?.[1] ?? null);
      if (outcome === "stop") break;
      if (outcome === "advanced") state.set(repo, [repo, nowMs]);
    }
  } catch (err) {
    if (err instanceof UnauthenticatedError) throw err;
    ctx.logger.warn(
      { service: SERVICE_ID, err: String(err), rateLimited: err instanceof RateLimitError },
      "bot-PR pass stopped for this tick (non-fatal)",
    );
  }
  return [...state.values()];
}

/** Never run first, then oldest first (ties by name); a repo run less than 60 minutes ago is not due. */
function dueRepos(
  watched: readonly string[],
  state: ReadonlyMap<string, BotPrRun>,
  nowMs: number,
): string[] {
  const due: { repo: string; at: number }[] = [];
  for (const repo of watched) {
    const at = state.get(repo)?.[1];
    if (at !== undefined && nowMs - at < BOT_PR_RUN_INTERVAL_MS) continue;
    due.push({ repo, at: at ?? Number.NEGATIVE_INFINITY });
  }
  return due.toSorted((a, b) => a.at - b.at || (a.repo < b.repo ? -1 : 1)).map((d) => d.repo);
}

/** GitHub search dates without milliseconds. */
const isoDateTime = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

function queriesFor(
  repo: string,
  lastRun: number | null,
  nowMs: number,
): { bot: BotName; q: string }[] {
  return BOTS.flatMap(({ bot, author }) => {
    if (lastRun === null) {
      const since = new Date(nowMs - FIRST_RUN_HISTORY_MS).toISOString().slice(0, 10);
      return [
        { bot, q: `repo:${repo} is:pr is:open ${author}` },
        { bot, q: `repo:${repo} is:pr is:closed ${author} closed:>=${since}` },
      ];
    }
    const since = isoDateTime(lastRun - LATER_RUN_OVERLAP_MS);
    return [{ bot, q: `repo:${repo} is:pr ${author} updated:>=${since}` }];
  });
}

/** One repo's run: every search (the run is started only when the budget holds them), then details. */
async function runRepo(run: Run, repo: string, lastRun: number | null): Promise<Outcome> {
  const queries = queriesFor(repo, lastRun, run.nowMs);
  if (run.budget.searches < queries.length) return "stop";
  const needs: DetailNeed[] = [];
  for (const { bot, q } of queries) {
    const outcome = await searchAllPages(run, repo, bot, q, needs);
    if (outcome !== "advanced") return outcome;
  }
  return fetchDetails(run, needs);
}

/** Takes one limiter token, or reports that the pass must end. */
async function acquire(run: Run, kind: "searches" | "details"): Promise<boolean> {
  if (run.budget[kind] <= 0) return false;
  if (!(await run.ctx.rateLimiter.tryAcquire(SERVICE_ID))) return false;
  run.budget[kind] -= 1;
  return true;
}

/** GET on the configured host; a 401 and a rate limit throw. `undefined` for a non-ok or unparseable body. */
async function getJsonRecord(
  run: Run,
  url: string,
  label: string,
): Promise<Record<string, unknown> | undefined> {
  const res = await fetchSameOriginOnly(url, {
    headers: buildGithubEventHeaders(run.input.pat, null),
  });
  if (res.status === 401) throw new UnauthenticatedError(`GitHub ${label}: unauthorized (401)`);
  throwGithubRateLimitErrorIfApplicable(run.ctx, res, label);
  if (!res.ok) return undefined;
  try {
    return asRecord(JSON.parse(await res.text()) as unknown);
  } catch {
    return undefined;
  }
}

async function searchAllPages(
  run: Run,
  repo: string,
  bot: BotName,
  q: string,
  needs: DetailNeed[],
): Promise<Outcome> {
  for (let page = 1; page <= MAX_BOT_PR_SEARCH_PAGES; page++) {
    if (!(await acquire(run, "searches"))) return "stop";
    const url = `${run.input.base.restRoot}/search/issues?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=${String(SEARCH_PAGE_SIZE)}&page=${String(page)}`;
    const rec = await getJsonRecord(run, url, "bot-PR search");
    const items = rec?.["items"];
    if (rec === undefined || !Array.isArray(items) || rec["incomplete_results"] === true) {
      run.ctx.logger.warn(
        { service: SERVICE_ID, repo, bot, page },
        "bot-PR search incomplete or failed; the repo stays due",
      );
      return "failed";
    }
    run.ctx.writeBatch(() => {
      for (const raw of items) {
        const need = writeHit(run, repo, bot, asRecord(raw));
        if (need !== undefined) needs.push(need);
      }
    });
    if (items.length < SEARCH_PAGE_SIZE) return "advanced";
    const total = numberField(rec, "total_count");
    if (
      page === MAX_BOT_PR_SEARCH_PAGES &&
      (total === undefined || total > page * SEARCH_PAGE_SIZE)
    ) {
      run.ctx.logger.info(
        { service: SERVICE_ID, repo, bot, capped: true, total },
        "bot-PR search has more hits than the pass reads; the newest were indexed",
      );
    }
  }
  return "advanced";
}

function storedMetadata(ctx: SyncContext, repoFull: string, num: number): Record<string, unknown> {
  const raw = ctx.itemMetadata(itemPrimaryKey(SERVICE_ID, githubPrExternalId(repoFull, num)));
  if (raw === null) return {};
  try {
    return asRecord(JSON.parse(raw) as unknown) ?? {};
  } catch {
    return {};
  }
}

function labelNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const l of raw) {
    const name = asRecord(l)?.["name"];
    if (typeof name === "string" && name !== "") out.push(name);
  }
  return out;
}

/** `bot_pr` always; `dependency_bumps` when one parses; `bot_pr_kind` for a maintenance PR. */
function botPrExtra(
  bot: BotName,
  pr: Record<string, unknown>,
  headRef: string | undefined,
): Record<string, unknown> {
  const parsed = parseBotPr({
    bot,
    title: stringField(pr, "title") ?? "",
    body: stringField(pr, "body"),
    headRef,
    labels: labelNames(pr["labels"]),
  });
  return {
    bot_pr: bot,
    ...(parsed.bumps.length > 0 ? { dependency_bumps: parsed.bumps } : {}),
    ...(parsed.kind === "maintenance" ? { bot_pr_kind: "maintenance" } : {}),
  };
}

/**
 * Upserts one search hit as a `pr` (the external id every other writer uses, so a PR the user also
 * touched stays one item). A hit that is not a PR of `repo` is skipped. Returns the detail fetch the
 * hit needs: open, and no stored head SHA or one older than the hit's `updated_at`.
 */
function writeHit(
  run: Run,
  repo: string,
  bot: BotName,
  hit: Record<string, unknown> | undefined,
): DetailNeed | undefined {
  if (hit === undefined || hit["pull_request"] === undefined) return undefined;
  const repoUrl = stringField(hit, "repository_url");
  const repoFull = repoUrl === undefined ? undefined : repoFullFromRepositoryUrl(repoUrl);
  const num = numberField(hit, "number");
  if (
    repoFull?.toLowerCase() !== repo.toLowerCase() ||
    repoFull === undefined ||
    num === undefined
  ) {
    return undefined;
  }
  const stored = storedMetadata(run.ctx, repoFull, num);
  // A search hit has no head ref: the stored `branch` (from an earlier detail or event) stands in.
  const extra = botPrExtra(bot, hit, stringField(stored, "branch"));
  run.input.upsertPr(run.ctx, repoFull, hit, run.nowMs, undefined, extra);
  if (stringField(hit, "state") !== "open") return undefined;
  const updatedMs = canonicalEpochMs(hit["updated_at"]);
  const shaAt = stored["head_sha_updated_at_ms"];
  const stale =
    typeof stored["head_sha"] !== "string" ||
    (updatedMs !== undefined && (typeof shaAt !== "number" || updatedMs > shaAt));
  return stale ? { repoFull, num, bot } : undefined;
}

/**
 * The detail fetch of this run's open bot PRs (U8): `head_sha` from `head.sha`. A failed fetch skips
 * that PR; running out of the per-tick budget or the limiter ends the pass with the repo still due,
 * so the PRs left over are fetched on a later tick.
 */
async function fetchDetails(run: Run, needs: readonly DetailNeed[]): Promise<Outcome> {
  for (const n of needs) {
    if (!(await acquire(run, "details"))) return "stop";
    const url = pullDetailUrl(run.input.base.restRoot, n.repoFull, n.num);
    const pr = await getJsonRecord(run, url, "bot-PR detail");
    if (pr === undefined || numberField(pr, "number") !== n.num) continue;
    const head = asRecord(pr["head"]);
    const sha = head === undefined ? undefined : stringField(head, "sha");
    const extra = {
      ...botPrExtra(n.bot, pr, head === undefined ? undefined : stringField(head, "ref")),
      ...(sha === undefined || sha === ""
        ? {}
        : { head_sha: sha, head_sha_updated_at_ms: canonicalEpochMs(pr["updated_at"]) }),
    };
    run.input.upsertPr(run.ctx, n.repoFull, pr, run.nowMs, undefined, extra);
  }
  return "advanced";
}
