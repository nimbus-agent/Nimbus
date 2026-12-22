import { describe, expect, test } from "bun:test";

import { parseApproveArgs, parseWindowArg } from "./approve.ts";

describe("parseWindowArg", () => {
  test("lists and ranges of days become sorted day numbers, each once", () => {
    expect(parseWindowArg("Sat,Mon-Tue,mon 09:00-12:00 UTC")).toEqual({
      days: [1, 2, 6],
      from: "09:00",
      to: "12:00",
      tz: "UTC",
    });
  });

  test.each([
    "09:00-12:00 UTC",
    "Funday 09:00-12:00 UTC",
    "Fri-Mon 09:00-12:00 UTC",
    "Mon-Tue-Wed 09:00-12:00 UTC",
    "Mon 9:00-12:00 UTC",
  ])("refuses %p", (spec) => {
    expect(parseWindowArg(spec)).toBeUndefined();
  });
});

describe("parseApproveArgs add, refused flag values", () => {
  const base = ["add", "--workflow", "w", "--step", "1"];

  test.each([
    [["--days", "soon"]],
    [["--max", "-1"]],
    [["--window", "never"]],
    [["--colour", "red"]],
    [["--days", "3", "--days", "4"]],
    [["--max"]],
    [["--max", "--days"]],
  ])("refuses %p", (extra) => {
    expect(parseApproveArgs([...base, ...extra])).toBeUndefined();
  });
});
