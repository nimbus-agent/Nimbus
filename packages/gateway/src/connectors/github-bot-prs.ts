/**
 * Phase 12 slice 6 (U3, U4, U5, U8): index the Dependabot and Renovate PRs of the repos the GitHub
 * sync watches (`ctx.githubWatchedRepos()`). Called from `github-sync.ts` after the snapshot searches
 * and the review pass, on both tick exits, so the user's own searches always run first.
 *
 * Best effort, in two layers: inside the pass a rate limit throws `RateLimitError` (through
 * `throwGithubRateLimitErrorIfApplicable`, which penalises the shared limiter) and aborts the loop; the
 * entry point catches it and returns the state with every repo completed earlier in the tick already
 * advanced, so the tick's events etag and snapshot results are kept. A 401 is rethrown; anything else
 * is warned. Requests go only to the configured host's `restRoot`, through `fetchSameOriginOnly`, each
 * with its body read bounded by the snapshot searches' deadline (`SNAPSHOT_FETCH_TIMEOUT_MS`); a timeout
 * is the repo's failure. A 403 is a rate limit only with `x-ratelimit-remaining: 0`, `retry-after` or a
 * body that says "rate limit" (GitHub's secondary limit can carry neither header); any other 403 (a GHES
 * host with rate limiting off, SAML, an IP allowlist) is the repo's own failure.
 *
 * State per repo: `[repo, lastRunMs, lastAttemptMs]`. A completed run sets both; a run that cannot
 * complete (a non-ok page, `incomplete_results`, any other failure of the repo) sets only the attempt,
 * so a failing repo backs off like a good one and never holds the front of the queue. A rate limit or
 * a limiter miss is not the repo's failure and changes neither time.
 *
 * Bounds: a repo is due 60 minutes after its last attempt; a new repo starts only while fewer than 6
 * search requests were used this tick, and a started run finishes its own pages (at most 4 queries x
 * 3 pages of 100; more is `capped`); at most 5 detail requests per repo and 10 per tick. Worst case
 * per tick: 17 searches (a 12-request run started at 5) and 10 details, every one through the limiter.
 */
import { itemPrimaryKey } from "../index/item-store.ts";
import { RateLimitError, type SyncContext, UnauthenticatedError } from "../sync/types.ts";
import { githubPrExternalId } from "./_lib/github/ids.ts";
import { SNAPSHOT_FETCH_TIMEOUT_MS } from "./_lib/work-snapshot-run.ts";
import type { ValidGithubBase } from "./github-api-base.ts";
import { type BotName, parseBotPr } from "./github-bot-pr-parse.ts";
import { repoFullFromRepositoryUrl } from "./github-issue-meta.ts";
import {
  buildGithubEventHeaders,
  pullDetailUrl,
  throwGithubRateLimitErrorIfApplicable,
  throwIfGithub403IsRateLimit,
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
export const MAX_BOT_PR_DETAILS_PER_REPO = 5;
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
const BOT_PR_KEY_SET: ReadonlySet<string> = new Set(BOT_PR_KEYS);

/**
 * `upsertPr`'s merge of its `extra`: narrowed to the bot keys (nothing else reaches a PR's metadata
 * through it) and put under the built `meta` (never over a built key); then `carry` (the stored row's
 * carry-forward); then a bot key written as `null` is dropped. The pass writes `null` for a key that no
 * longer applies (a body that stopped parsing, a PR no longer maintenance), so the carry-forward does
 * not refill a stale value.
 */
export function carryBotPrKeys(
  extra: Readonly<Record<string, unknown>> | undefined,
  meta: Record<string, unknown>,
  carry: (m: Record<string, unknown>) => Record<string, unknown>,
): Record<string, unknown> {
  const bot = Object.entries(extra ?? {}).filter(([k]) => BOT_PR_KEY_SET.has(k));
  const carried = carry({ ...Object.fromEntries(bot), ...meta });
  return Object.fromEntries(
    Object.entries(carried).filter(([k, v]) => !(v === null && BOT_PR_KEY_SET.has(k))),
  );
}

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
  /** One request's deadline, body read included; absent is `SNAPSHOT_FETCH_TIMEOUT_MS` (tests shorten it). */
  readonly requestTimeoutMs?: number;
}

interface Run {
  readonly ctx: SyncContext;
  readonly input: BotPrPassInput;
  readonly nowMs: number;
  readonly used: { searches: number; details: number };
}

/** An open bot PR whose head SHA is missing or older than the hit. */
interface DetailNeed {
  readonly repoFull: string;
  readonly num: number;
  readonly bot: BotName;
  readonly updatedMs: number | undefined;
}

/**
 * `failed`: the repo's own failure (attempt recorded); `stop`: a limiter miss before the run's first
 * search (nothing recorded, the pass ends); `failed-stop`: a limiter miss after it (attempt recorded, the
 * pass ends); otherwise the run completed with this `lastRunMs`, and `stop` says the pass ends after it.
 */
type Outcome =
  | "failed"
  | "stop"
  | "failed-stop"
  | { readonly lastRunMs: number; readonly stop: boolean };

/** Never throws a rate limit: see the module comment. Returns the new state, pruned to the watched set. */
export async function runGithubBotPrPass(
  ctx: SyncContext,
  input: BotPrPassInput,
): Promise<BotPrRun[]> {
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
    return [...(input.prev ?? [])];
  }
  const prevByKey = new Map((input.prev ?? []).map((r) => [r[0].toLowerCase(), r]));
  const state = new Map<string, BotPrRun>();
  for (const repo of watched) {
    const p = prevByKey.get(repo.toLowerCase());
    if (p !== undefined) state.set(repo, [repo, p[1], p[2]]);
  }
  const run: Run = { ctx, input, nowMs, used: { searches: 0, details: 0 } };
  try {
    for (const repo of dueRepos(watched, state, nowMs)) {
      if (run.used.searches >= MAX_BOT_PR_SEARCHES_PER_TICK) break;
      const lastRunMs = state.get(repo)?.[1] ?? null;
      const outcome = await runRepoRecordingFailure(run, repo, lastRunMs, state);
      if (outcome === "stop") break;
      if (outcome === "failed" || outcome === "failed-stop") {
        state.set(repo, [repo, lastRunMs, nowMs]);
        if (outcome === "failed-stop") break;
        continue;
      }
      state.set(repo, [repo, outcome.lastRunMs, nowMs]);
      if (outcome.stop) break;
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

/**
 * `runRepo`, with any failure other than a rate limit or a 401 recorded as the repo's attempt (the
 * pass then ends: an unexpected error, a network failure most likely, would fail the next repo too).
 */
async function runRepoRecordingFailure(
  run: Run,
  repo: string,
  lastRunMs: number | null,
  state: Map<string, BotPrRun>,
): Promise<Outcome> {
  try {
    return await runRepo(run, repo, lastRunMs);
  } catch (err) {
    if (err instanceof RateLimitError || err instanceof UnauthenticatedError) throw err;
    state.set(repo, [repo, lastRunMs, run.nowMs]);
    throw err;
  }
}

/**
 * Never tried first, then the oldest last attempt; one tried within 60 minutes is not due. Equal times
 * (several never tried, say) go by name rotated by the hour, so no repo is first every hour.
 */
function dueRepos(
  watched: readonly string[],
  state: ReadonlyMap<string, BotPrRun>,
  nowMs: number,
): string[] {
  const names = watched.toSorted();
  const shift = Math.floor(nowMs / BOT_PR_RUN_INTERVAL_MS) % Math.max(1, names.length);
  const rank = (repo: string): number =>
    (names.indexOf(repo) - shift + names.length) % Math.max(1, names.length);
  const due: { repo: string; at: number }[] = [];
  for (const repo of watched) {
    const s = state.get(repo);
    const at = s === undefined ? undefined : Math.max(s[1] ?? s[2], s[2]);
    if (at !== undefined && nowMs - at < BOT_PR_RUN_INTERVAL_MS) continue;
    due.push({ repo, at: at ?? Number.NEGATIVE_INFINITY });
  }
  return due.toSorted((a, b) => a.at - b.at || rank(a.repo) - rank(b.repo)).map((d) => d.repo);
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

/** One repo's run: every search and its pages (a started run finishes them), then the details. */
async function runRepo(run: Run, repo: string, lastRun: number | null): Promise<Outcome> {
  const needs = new Map<number, DetailNeed>();
  const usedBefore = run.used.searches;
  for (const { bot, q } of queriesFor(repo, lastRun, run.nowMs)) {
    const outcome = await searchAllPages(run, repo, bot, q, needs);
    // A limiter miss once this run has spent a search is the run's attempt: it backs off an hour.
    if (outcome === "stop" && run.used.searches > usedBefore) return "failed-stop";
    if (outcome !== "ok") return outcome;
  }
  return fetchDetails(run, [...needs.values()]);
}

/** Takes one limiter token (the detail cap checked first), or reports that the pass must end. */
async function acquire(run: Run, kind: "searches" | "details"): Promise<boolean> {
  if (kind === "details" && run.used.details >= MAX_BOT_PR_DETAILS_PER_TICK) return false;
  if (!(await run.ctx.rateLimiter.tryAcquire(SERVICE_ID))) return false;
  run.used[kind] += 1;
  return true;
}

type JsonResult = { readonly rec: Record<string, unknown> | undefined; readonly status: number };

/**
 * GET on the configured host; a 401, a rate limit and a timeout throw. `rec` is undefined for a non-ok
 * or bad body. A 403 is a rate limit only as `throwIfGithub403IsRateLimit` says; otherwise a non-ok.
 */
async function getJsonRecord(run: Run, url: string, label: string): Promise<JsonResult> {
  const { res, text } = await fetchText(run, url);
  if (res.status === 401) throw new UnauthenticatedError(`GitHub ${label}: unauthorized (401)`);
  if (res.status === 403) {
    throwIfGithub403IsRateLimit(run.ctx, res, text, label);
    return { rec: undefined, status: res.status };
  }
  throwGithubRateLimitErrorIfApplicable(run.ctx, res, label);
  if (!res.ok) return { rec: undefined, status: res.status };
  try {
    return { rec: asRecord(JSON.parse(text) as unknown), status: res.status };
  } catch {
    return { rec: undefined, status: res.status };
  }
}

/**
 * The request and its body read under one deadline, with the snapshot searches' ref'd timer
 * (`AbortSignal.timeout`'s timer does not keep the loop alive) and their race, so a fetch that
 * ignores the signal is bounded too. The timeout throws: the repo's failure.
 */
async function fetchText(run: Run, url: string): Promise<{ res: Response; text: string }> {
  const controller = new AbortController();
  const ms = run.input.requestTimeoutMs ?? SNAPSHOT_FETCH_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), ms);
  const timedOut = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => reject(new Error("bot-PR request timed out")),
      {
        once: true,
      },
    );
  });
  const request = async (): Promise<{ res: Response; text: string }> => {
    const headers = buildGithubEventHeaders(run.input.pat, null);
    const res = await fetchSameOriginOnly(url, { headers, signal: controller.signal });
    return { res, text: await res.text() };
  };
  try {
    return await Promise.race([request(), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

async function searchAllPages(
  run: Run,
  repo: string,
  bot: BotName,
  q: string,
  needs: Map<number, DetailNeed>,
): Promise<"ok" | "failed" | "stop"> {
  for (let page = 1; page <= MAX_BOT_PR_SEARCH_PAGES; page++) {
    if (!(await acquire(run, "searches"))) return "stop";
    const url = `${run.input.base.restRoot}/search/issues?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=${String(SEARCH_PAGE_SIZE)}&page=${String(page)}`;
    const { rec, status } = await getJsonRecord(run, url, "bot-PR search");
    const items = rec?.["items"];
    if (rec === undefined || !Array.isArray(items) || rec["incomplete_results"] === true) {
      // One warning per repo per attempt (the run ends here); the status, never the request.
      run.ctx.logger.warn(
        { service: SERVICE_ID, repo, bot, page, status },
        "bot-PR search incomplete or failed; the repo is tried again in an hour",
      );
      return "failed";
    }
    run.ctx.writeBatch(() => {
      for (const raw of items) {
        // A PR that updates mid-run can move to a later page: one need per PR, its newest hit.
        const need = writeHit(run, repo, bot, asRecord(raw));
        if (need !== undefined) needs.set(need.num, newer(needs.get(need.num), need));
      }
    });
    if (items.length < SEARCH_PAGE_SIZE) return "ok";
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
  return "ok";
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

/**
 * `bot_pr` always; `dependency_bumps` when one parses; `bot_pr_kind` for a maintenance PR. A key that
 * does not apply is `null`, which `upsertPr` drops instead of carrying the stored value forward.
 */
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
    dependency_bumps: parsed.bumps.length > 0 ? parsed.bumps : null,
    bot_pr_kind: parsed.kind === "maintenance" ? "maintenance" : null,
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
  if (repoFull === undefined || num === undefined) return undefined;
  if (repoFull.toLowerCase() !== repo.toLowerCase()) return undefined;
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
  return stale ? { repoFull, num, bot, updatedMs } : undefined;
}

/**
 * The detail fetch of this run's open bot PRs (U8): `head_sha` from `head.sha`. A failed fetch skips
 * that PR. When the per-tick cap or the limiter leaves some unfetched, the run still completes, but
 * its `lastRunMs` is the oldest left-over PR's `updated_at`, so the next run's `updated:>=` search
 * returns them again (fetched ones are skipped by the stored head SHA). It does not hold the repo:
 * the run counts as complete (the next is an hour later, like any other), it re-searches only the
 * later-run window, never the first-run year, and every detail fetched leaves the set for good unless
 * the PR changes again. A limiter miss also ends the pass. At most 5 per repo per tick, so one repo
 * with many open PRs cannot take the whole tick's 10.
 */
async function fetchDetails(run: Run, needs: readonly DetailNeed[]): Promise<Outcome> {
  for (const [i, n] of needs.entries()) {
    if (i >= MAX_BOT_PR_DETAILS_PER_REPO) {
      return { lastRunMs: oldestUpdated(run.nowMs, needs.slice(i)), stop: false };
    }
    if (!(await acquire(run, "details"))) {
      const limiterMiss = run.used.details < MAX_BOT_PR_DETAILS_PER_TICK;
      return { lastRunMs: oldestUpdated(run.nowMs, needs.slice(i)), stop: limiterMiss };
    }
    const url = pullDetailUrl(run.input.base.restRoot, n.repoFull, n.num);
    const { rec: pr } = await getJsonRecord(run, url, "bot-PR detail");
    if (pr === undefined || numberField(pr, "number") !== n.num) continue;
    const head = asRecord(pr["head"]);
    const sha = head === undefined ? undefined : stringField(head, "sha");
    const extra = {
      ...botPrExtra(n.bot, pr, head === undefined ? undefined : stringField(head, "ref")),
      // Written together: an unparsed time is `null` (cleared), never a stored time beside a new SHA.
      ...(sha === undefined || sha === ""
        ? {}
        : { head_sha: sha, head_sha_updated_at_ms: canonicalEpochMs(pr["updated_at"]) ?? null }),
    };
    run.input.upsertPr(run.ctx, n.repoFull, pr, run.nowMs, undefined, extra);
  }
  return { lastRunMs: run.nowMs, stop: false };
}

/** Of two needs for one PR, the one from the newer hit (an unknown time is older). */
function newer(a: DetailNeed | undefined, b: DetailNeed): DetailNeed {
  if (a === undefined) return b;
  return (a.updatedMs ?? Number.NEGATIVE_INFINITY) > (b.updatedMs ?? Number.NEGATIVE_INFINITY)
    ? a
    : b;
}

/**
 * The oldest `updated_at` of the PRs left without a detail fetch, or `nowMs` when none is known; never
 * earlier than the first run's year (an older left-over waits until it changes).
 */
function oldestUpdated(nowMs: number, left: readonly DetailNeed[]): number {
  let at = nowMs;
  for (const n of left) if (n.updatedMs !== undefined && n.updatedMs < at) at = n.updatedMs;
  return Math.max(at, nowMs - FIRST_RUN_HISTORY_MS);
}
