import { expect, test } from "bun:test";
import { firstDayOfWeek, WEEK_STARTS, weekStartName } from "./calendar-week.ts";

test("every date of a week leads to its one first day", () => {
  const names = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  for (const first of WEEK_STARTS) {
    for (let d = 1; d <= 14; d += 1) {
      const date = Date.UTC(2027, 0, d);
      const start = firstDayOfWeek(date, first);
      expect(names[new Date(start).getUTCDay()]).toBe(weekStartName(first));
      expect(date - start).toBeGreaterThanOrEqual(0);
      expect(date - start).toBeLessThan(7 * 86_400_000);
    }
  }
});
