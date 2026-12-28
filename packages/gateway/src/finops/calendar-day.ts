/** Whether `day` (`YYYY-MM-DD`) is in the calendar. `Date.parse` alone reads 2026-02-30 as 2 March. */
export function isCalendarDay(day: string): boolean {
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}
