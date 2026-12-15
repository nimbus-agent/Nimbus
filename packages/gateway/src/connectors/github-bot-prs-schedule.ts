/**
 * The bot-PR pass's schedule (`github-bot-prs.ts`): which repos are due and in what order, the state
 * carried from the cursor, and each run's searches. Pure: no request is made here.
 */
import { compareCodeUnits } from "../security/findings/normalize.ts";
import type { BotName } from "./github-bot-pr-parse.ts";
import type { BotPrRun } from "./github-sync-cursor.ts";

const MIN_MS = 60_000;
export const BOT_PR_RUN_INTERVAL_MS = 60 * MIN_MS;
export const FIRST_RUN_HISTORY_MS = 365 * 24 * 60 * MIN_MS;
const LATER_RUN_OVERLAP_MS = 10 * MIN_MS;

const BOTS: readonly { readonly bot: BotName; readonly author: string }[] = [
  { bot: "dependabot", author: "author:app/dependabot" },
  { bot: "renovate", author: "author:app/renovate" },
];

/** The previous state of each still-watched repo (matched case-insensitively), under its watched name. */
export function carriedState(
  watched: readonly string[],
  prev: readonly BotPrRun[] | null | undefined,
): Map<string, BotPrRun> {
  const prevByKey = new Map((prev ?? []).map((r) => [r[0].toLowerCase(), r]));
  const state = new Map<string, BotPrRun>();
  for (const repo of watched) {
    const p = prevByKey.get(repo.toLowerCase());
    if (p !== undefined) state.set(repo, [repo, p[1], p[2]]);
  }
  return state;
}

/**
 * Never tried first, then the oldest last attempt; one tried within 60 minutes is not due. Equal times
 * (several never tried, say) go by name rotated by the hour, so no repo is first every hour.
 */
export function dueRepos(
  watched: readonly string[],
  state: ReadonlyMap<string, BotPrRun>,
  nowMs: number,
): string[] {
  const names = watched.toSorted(compareCodeUnits);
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

export function queriesFor(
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

/** `items` rotated left by the hour (`floor(now / 1 h) mod length`), as the due order rotates repos. */
export function rotatedByHour<T>(items: readonly T[], nowMs: number): T[] {
  if (items.length === 0) return [];
  const shift = Math.floor(nowMs / BOT_PR_RUN_INTERVAL_MS) % items.length;
  return [...items.slice(shift), ...items.slice(0, shift)];
}
