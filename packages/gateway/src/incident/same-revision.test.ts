import { expect, test } from "bun:test";
import { SHA } from "./__fixtures__/index-writers.ts";
import { sameRevision } from "./same-revision.ts";

test.each<[string, string, string, boolean]>([
  ["the same", SHA, SHA, true],
  ["another case", SHA, SHA.toUpperCase(), true],
  ["the first one cut", SHA.slice(0, 7), SHA, true],
  ["the second one cut", SHA, SHA.slice(0, 7), true],
  ["cut too short", SHA, SHA.slice(0, 6), false],
  ["different", SHA, "b".repeat(40), false],
  ["both unknown", "", "", false],
  ["one unknown", SHA, "", false],
])("%s", (_name, a, b, same) => {
  expect(sameRevision(a, b)).toBe(same);
});
