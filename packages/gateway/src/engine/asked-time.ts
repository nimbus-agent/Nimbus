import { DEFAULT_WEEK_START, firstDayOfWeek, type WeekStart } from "../util/calendar-week.ts";
import { parseAtTime } from "../util/point-in-time-parse.ts";
import { type WallTime, wallOfInstant, wallToInstantMs } from "../util/zoned-time.ts";

/** The words of a question for what happened to an item, and when. */

export type EventWord = "opened" | "merged" | "resolved" | "started" | "updated";

export type Clock = {
  readonly nowMs: number;
  readonly zone: string;
  /** The first day of "this week"; Monday when absent. */
  readonly weekStart?: WeekStart;
};

/**
 * "Updated" only where the sentence ends or a time or the kind follows: "changed title" and "changed to closed" ask
 * which change it was, and the index holds only when the last one was.
 */
const AFTER_UPDATED = [
  "in|on|at|since|during|within|over|this|last|past|today|yesterday|recently",
  "issues?|tickets?|prs?|mrs?|pull|merge",
].join("|");
const UPDATED = new RegExp(
  String.raw`\b(?:updated|changed|modified|edited|touched)\b(?=\s*(?:$|[?!.,;])|\s+(?:${AFTER_UPDATED})\b)`,
  "gi",
);

export const EVENTS: ReadonlyArray<readonly [RegExp, EventWord]> = [
  [/\bmerged\b/gi, "merged"],
  [/\b(?:opened|created|raised|reported|filed)\b/gi, "opened"],
  [/\bresolved\b/gi, "resolved"],
  [/\bstarted\b/gi, "started"],
  [UPDATED, "updated"],
];

export const NEWEST = /\b(?:newest|latest|most recent|last(?!\s+time\b))\b/gi;

const UNIT = { hour: "h", day: "d", week: "w", month: "d" } as const;
const BACK =
  /\b(since\s+)?(the\s+)?(last|past|this)\s+(?:(\d{1,3})\s+)?(hour|day|week|month)s?\b/gi;
const DAY_WORD = /\b(since\s+)?(today|yesterday)\b/gi;
const SINCE_DATE = /\bsince\s+(\d{4}-\d{2}-\d{2})\b/gi;
const SINCE_WEEKDAY =
  /\bsince\s+(last\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/gi;
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

type Span = { readonly fromMs: number; readonly toMs?: number };

/** The start of a calendar date (its UTC midnight) in `zone`. */
function startOfDay(date: number, zone: string): number {
  const day = new Date(date);
  const wall = { y: day.getUTCFullYear(), mo: day.getUTCMonth() + 1, d: day.getUTCDate() };
  return wallToInstantMs({ ...wall, h: 0, mi: 0, s: 0 }, zone) ?? date;
}

/**
 * "This week" and "last week" are weeks of the calendar, and so are the months. "The last week", "the past week" and
 * "the last 2 weeks" run back from now: undefined here.
 */
function calendarDays(
  words: RegExpMatchArray,
  now: WallTime,
  weekStart: WeekStart,
): { readonly from: number; readonly to?: number } | undefined {
  const [, since, the, which, count, unit] = words.map((w) => w?.toLowerCase());
  if (count !== undefined || (unit !== "week" && unit !== "month")) return undefined;
  if (which === "past" || (which === "last" && the !== undefined)) return undefined;
  const starts = (back: number): number =>
    unit === "month"
      ? Date.UTC(now.y, now.mo - 1 - back, 1)
      : firstDayOfWeek(Date.UTC(now.y, now.mo - 1, now.d - 7 * back), weekStart);
  if (which === "this") return { from: starts(0) };
  return since === undefined ? { from: starts(1), to: starts(0) } : { from: starts(1) };
}

/** The last such day, today included; "since last Tuesday", said on a Tuesday, is a week ago. */
function weekdaySince(name: string, last: boolean, now: WallTime): number {
  const today = new Date(Date.UTC(now.y, now.mo - 1, now.d)).getUTCDay();
  const days = (today - WEEKDAYS.indexOf(name) + 7) % 7;
  return Date.UTC(now.y, now.mo - 1, now.d - (days === 0 && last ? 7 : days));
}

/** The spans of time in `text`, each with the words that name it. */
export function spansIn(
  text: string,
  clock: Clock,
): Array<{ words: RegExpMatchArray; span: Span }> {
  const at = (raw: string): number => parseAtTime(raw, clock.nowMs, clock.zone);
  const day = (date: number): number => startOfDay(date, clock.zone);
  const now = wallOfInstant(clock.nowMs, clock.zone);
  if (now === undefined) return [];
  const back = [...text.matchAll(BACK)].map((words) => {
    const days = calendarDays(words, now, clock.weekStart ?? DEFAULT_WEEK_START);
    if (days !== undefined) {
      const { from, to } = days;
      return { words, span: { fromMs: day(from), ...(to === undefined ? {} : { toMs: day(to) }) } };
    }
    const unit = (words[5] ?? "day").toLowerCase() as keyof typeof UNIT;
    const count = Number(words[4] ?? "1") * (unit === "month" ? 30 : 1);
    return { words, span: { fromMs: at(`-${String(count)}${UNIT[unit]}`) } };
  });
  const days = [...text.matchAll(DAY_WORD)].map((words) => {
    const day = (words[2] ?? "today").toLowerCase();
    const ends = day === "yesterday" && words[1] === undefined;
    const fromMs = at(`${day}-00:00`);
    return { words, span: ends ? { fromMs, toMs: at("today-00:00") } : { fromMs } };
  });
  const dates = [...text.matchAll(SINCE_DATE)].map((words) => ({
    words,
    span: { fromMs: at(words[1] ?? "") },
  }));
  const weekdays = [...text.matchAll(SINCE_WEEKDAY)].map((words) => ({
    words,
    span: {
      fromMs: day(weekdaySince((words[2] ?? "").toLowerCase(), words[1] !== undefined, now)),
    },
  }));
  return [...back, ...days, ...dates, ...weekdays];
}

/** Whether a text names something that happens to an item, a time, or the newest. */
export function namesTime(text: string): boolean {
  const words = [...EVENTS.map(([re]) => re), BACK, DAY_WORD, SINCE_DATE, SINCE_WEEKDAY, NEWEST];
  return words.some((re) => text.search(re) !== -1);
}
