import { expect, test } from "bun:test";
import { utcDay, utcMinute, utcSecond } from "./utc-text.ts";

const AT = Date.UTC(2026, 10, 30, 23, 59, 58, 999);

test("UTC on every computer, whatever its time zone", () => {
  expect(utcDay(AT)).toBe("2026-11-30");
  expect(utcMinute(AT)).toBe("2026-11-30 23:59 UTC");
  expect(utcSecond(AT)).toBe("2026-11-30 23:59:58 UTC");
});

test("a time that is none is refused, not printed", () => {
  expect(() => utcDay(Number.NaN)).toThrow(RangeError);
});
