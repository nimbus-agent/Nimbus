// What the `github_security` connector remembers between runs, kept in its cursor: per watched repository and list
// whether it was read, when, and when it was last tried. The security report reads it too, so that a list nobody could
// read is never taken for a list without findings. Pure.

import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "../nimbus-json-cursor.ts";
import { ALERT_LISTS, type AlertList } from "./alert-mapping.ts";

const CURSOR_PREFIX = "nimbus-ghsec1:";
export const LIST_INTERVAL_MS = 60 * 60_000;
const FORGET_AFTER_MS = 24 * 60 * 60_000;

const LIST_STATES = [
  "read",
  "cut",
  "not_read_yet",
  "failed",
  "off",
  "not_allowed",
  "off_or_not_allowed",
] as const;
export type ListState = (typeof LIST_STATES)[number];

export type ListMemory = {
  readonly state: ListState;
  /** Up to when the index holds what GitHub had. */
  readonly completeMs: number | null;
  readonly attemptMs: number | null;
  /** The last read of everything open; null asks for one at the next turn. */
  readonly wholeMs: number | null;
};

export type RepoMemory = {
  /** `owner/repo` as the watched list spells it. */
  readonly name: string;
  readonly lists: Readonly<Record<AlertList, ListMemory>>;
  readonly unwatchedSince: number | null;
};

/** `dropped`: watched repositories beyond the 50 that are read. */
export type AlertMemory = { readonly repos: readonly RepoMemory[]; readonly dropped: number };

export const NOT_READ_YET: ListMemory = {
  state: "not_read_yet",
  completeMs: null,
  attemptMs: null,
  wholeMs: null,
};

/** What is known of a repository before its first read. */
export function unreadRepo(name: string): RepoMemory {
  return { name, lists: eachList(() => NOT_READ_YET), unwatchedSince: null };
}

export function withList(
  m: AlertMemory,
  repo: string,
  list: AlertList,
  memory: ListMemory,
): AlertMemory {
  const repos = m.repos.map((r) =>
    r.name === repo ? { ...r, lists: { ...r.lists, [list]: memory } } : r,
  );
  return { ...m, repos };
}

/** The three lists of one repository, each made by `make`. */
function eachList(make: (list: AlertList) => ListMemory): RepoMemory["lists"] {
  return { dependabot: make("dependabot"), code: make("code"), secret: make("secret") };
}

export function encodeAlertMemory(m: AlertMemory): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, {
    repos: m.repos.map((r) => [
      r.name,
      ALERT_LISTS.map((list) => {
        const { state, completeMs, attemptMs, wholeMs } = r.lists[list];
        return [state, completeMs, attemptMs, wholeMs];
      }),
      r.unwatchedSince,
    ]),
    dropped: m.dropped,
  });
}

/** Null is "never"; undefined is no time at all, or one that lies in the future. */
function timeOf(v: unknown, nowMs: number): number | null | undefined {
  if (v === null) return null;
  return typeof v === "number" && v >= 0 && v <= nowMs ? v : undefined;
}

function decodeList(v: unknown, nowMs: number): ListMemory {
  const parts: readonly unknown[] = Array.isArray(v) ? v : [];
  const state = LIST_STATES.find((s) => s === parts[0]);
  const completeMs = timeOf(parts[1], nowMs);
  const attemptMs = timeOf(parts[2], nowMs);
  const wholeMs = timeOf(parts[3], nowMs);
  const known =
    state !== undefined &&
    completeMs !== undefined &&
    attemptMs !== undefined &&
    wholeMs !== undefined;
  if (!known) return NOT_READ_YET;
  const saysRead = state === "read" || state === "cut";
  return saysRead && completeMs === null ? NOT_READ_YET : { state, completeMs, attemptMs, wholeMs };
}

function decodeRepo(v: unknown, nowMs: number): RepoMemory | null {
  if (!Array.isArray(v)) return null;
  const [name, lists, unwatched] = v as unknown[];
  if (typeof name !== "string" || name === "") return null;
  const stored: readonly unknown[] = Array.isArray(lists) ? lists : [];
  return {
    name,
    lists: eachList((list) => decodeList(stored[ALERT_LISTS.indexOf(list)], nowMs)),
    unwatchedSince: timeOf(unwatched, nowMs) ?? null,
  };
}

/** Null when nothing was read yet. A damaged entry costs only itself: that list is read again. */
export function decodeAlertMemory(cursor: string | null, nowMs = Date.now()): AlertMemory | null {
  const raw = decodeNimbusJsonCursorObject(cursor, CURSOR_PREFIX);
  const repos = raw?.["repos"];
  if (!Array.isArray(repos)) return null;
  const dropped = raw?.["dropped"];
  return {
    repos: repos.flatMap((r) => decodeRepo(r, nowMs) ?? []),
    dropped:
      typeof dropped === "number" && Number.isSafeInteger(dropped) ? Math.max(0, dropped) : 0,
  };
}

/** The repositories that count: one in its last day is neither asked for nor reported on. */
export function watchedRepos(m: AlertMemory): readonly RepoMemory[] {
  return m.repos.filter((r) => r.unwatchedSince === null);
}

/**
 * The memory for the repositories watched now. One that is no longer watched is kept for a day, because a broken
 * `nimbus.toml` or an empty catalog must not throw its history away; after that `forget` names it.
 */
export function carryRepos(
  prev: AlertMemory | null,
  watched: { readonly repos: readonly string[]; readonly dropped: number },
  nowMs: number,
): { readonly memory: AlertMemory; readonly forget: readonly string[] } {
  const before = new Map((prev?.repos ?? []).map((r) => [r.name.toLowerCase(), r]));
  const now = watched.repos.map((name): RepoMemory => {
    const known = before.get(name.toLowerCase());
    before.delete(name.toLowerCase());
    return { ...(known ?? unreadRepo(name)), name, unwatchedSince: null };
  });
  const forget: string[] = [];
  for (const left of before.values()) {
    const unwatchedSince = left.unwatchedSince ?? nowMs;
    if (nowMs - unwatchedSince > FORGET_AFTER_MS) forget.push(left.name);
    else now.push({ ...left, unwatchedSince });
  }
  return { memory: { repos: now, dropped: watched.dropped }, forget };
}

/** The lists whose turn it is, all of them when the owner asks: those never tried, then the oldest attempt. */
export function dueLists(
  m: AlertMemory,
  nowMs: number,
  forced = false,
): readonly { readonly repo: string; readonly list: AlertList }[] {
  const due = watchedRepos(m).flatMap((r) =>
    ALERT_LISTS.flatMap((list) => {
      const { attemptMs } = r.lists[list];
      const rests = attemptMs !== null && nowMs - attemptMs < LIST_INTERVAL_MS;
      if (rests && !forced) return [];
      return [{ repo: r.name, list, last: attemptMs ?? Number.NEGATIVE_INFINITY }];
    }),
  );
  // Compared, not subtracted: the difference of two "never" is no number.
  const order = (a: number, b: number): number => {
    if (a === b) return 0;
    return a < b ? -1 : 1;
  };
  return due.toSorted((a, b) => order(a.last, b.last)).map(({ repo, list }) => ({ repo, list }));
}
