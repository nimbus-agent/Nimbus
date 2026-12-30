/** The day a calendar week starts on: `[time] week_start`. */
export const WEEK_STARTS = ["monday", "sunday", "saturday"] as const;
export type WeekStart = (typeof WEEK_STARTS)[number];
export const DEFAULT_WEEK_START: WeekStart = "monday";

const DAY_MS = 86_400_000;
const DAY_NUMBER: Readonly<Record<WeekStart, number>> = { sunday: 0, monday: 1, saturday: 6 };
const DAY_NAME: Readonly<Record<WeekStart, string>> = {
  sunday: "Sunday",
  monday: "Monday",
  saturday: "Saturday",
};

export const weekStartName = (first: WeekStart): string => DAY_NAME[first];

/** The first day of the week that holds `date`. Both are calendar dates as UTC midnight ms, without a zone. */
export function firstDayOfWeek(date: number, first: WeekStart): number {
  const since = (new Date(date).getUTCDay() - DAY_NUMBER[first] + 7) % 7;
  return date - since * DAY_MS;
}

/** `2026-12-28`: the UTC date of an instant. */
export function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
