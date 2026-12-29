/** Times for the person at this terminal, in this computer's own time zone. */

const two = (n: number): string => String(n).padStart(2, "0");

/** Like "Wed 2026-11-25 09:00". */
export function localDateTime(ms: number): string {
  const d = new Date(ms);
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()] ?? "";
  return `${day} ${String(d.getFullYear())}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** Like "14:05:30". */
export function localClock(ms: number): string {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map(two).join(":");
}
