import { expect, test } from "bun:test";

import { detectAcronymExpansions, findNearMisses } from "./near-miss.ts";

test("detects an expansion followed by a parenthesized acronym", () => {
  const found = detectAcronymExpansions("we adopted Change Data Record (CDR) last year");
  expect(found).toEqual([{ acronymKey: "cdr", expansion: "Change Data Record" }]);
});

test("ignores a parenthesized acronym whose initials do not match", () => {
  expect(detectAcronymExpansions("Some Other Words (XYZ) here")).toEqual([]);
});

test("returns an empty array when there is no pattern", () => {
  expect(detectAcronymExpansions("nothing to see")).toEqual([]);
});

test("finds keys within edit distance two", () => {
  expect(findNearMisses("cdr", ["cdc", "sre", "cdrs"])).toContain("cdc");
});

test("never returns the term itself", () => {
  expect(findNearMisses("cdr", ["cdr", "cdc"])).not.toContain("cdr");
});

test("excludes keys beyond edit distance two", () => {
  expect(findNearMisses("cdr", ["deployment"])).toEqual([]);
});

test("respects the limit", () => {
  const out = findNearMisses("cdr", ["cdc", "cdx", "cdq", "cds"], 2);
  expect(out).toHaveLength(2);
});

test("handles an empty known list", () => {
  expect(findNearMisses("cdr", [])).toEqual([]);
});

test("an acronym is found at each occurrence, and a mismatching one between them is skipped", () => {
  const text =
    "Change Data Record (CDR) then Some Other Words (XYZ) and Service Level Objective (SLO)";
  expect(detectAcronymExpansions(text)).toEqual([
    { acronymKey: "cdr", expansion: "Change Data Record" },
    { acronymKey: "slo", expansion: "Service Level Objective" },
  ]);
});

test("a single insertion, deletion or substitution is a near miss; three edits are not", () => {
  expect(findNearMisses("deploy", ["deploys", "deplo", "deplay"])).toEqual([
    "deploys",
    "deplo",
    "deplay",
  ]);
  expect(findNearMisses("deploy", ["deployed"])).toEqual(["deployed"]);
  expect(findNearMisses("deploy", ["depxxxy"])).toEqual([]);
  expect(findNearMisses("abcdef", ["abc"])).toEqual([]);
});

test("keys whose length differs by more than two are rejected without comparing them", () => {
  expect(findNearMisses("ab", ["abcde", "abcd"])).toEqual(["abcd"]);
});
