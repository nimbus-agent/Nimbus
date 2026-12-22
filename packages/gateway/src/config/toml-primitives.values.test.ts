import { describe, expect, test } from "bun:test";

import { assignPositiveInt, intInRange, lowerDeduped } from "./toml-primitives.ts";

describe("intInRange", () => {
  test("takes both bounds, and reports anything else before using the fallback", () => {
    const said: string[] = [];
    const read = (raw: string) => intInRange(raw, 1, 9, "[x].y", 4, (m) => said.push(m));
    expect([read("1"), read("9")]).toEqual([1, 9]);
    expect(said).toEqual([]);
    expect([read("0"), read("10"), read("many")]).toEqual([4, 4, 4]);
    expect(said).toEqual([
      "[x].y must be an integer 1..9 (got: 0); using 4",
      "[x].y must be an integer 1..9 (got: 10); using 4",
      "[x].y must be an integer 1..9 (got: many); using 4",
    ]);
  });
});

describe("lowerDeduped", () => {
  test("trims, lower-cases and drops blanks and repeats, keeping first-seen order", () => {
    expect(lowerDeduped([" P2", "p1", "", "  ", "P2 ", "P1"])).toEqual(["p2", "p1"]);
  });
});

describe("assignPositiveInt", () => {
  test("assigns only a whole number above zero", () => {
    const seen: number[] = [];
    for (const raw of ["5", "0", "-3", "soon", ""]) assignPositiveInt(raw, (n) => seen.push(n));
    expect(seen).toEqual([5]);
  });
});
