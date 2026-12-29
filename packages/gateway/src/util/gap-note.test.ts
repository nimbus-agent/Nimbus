import { expect, test } from "bun:test";
import { gapNote } from "./gap-note.ts";

test("a remediation that is not there leaves no key behind", () => {
  expect(Object.keys(gapNote("a", "b"))).toEqual(["category", "detail"]);
  expect(gapNote("a", "b", "c")).toEqual({ category: "a", detail: "b", remediation: "c" });
});
