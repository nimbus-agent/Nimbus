import { expect, test } from "bun:test";
import { byRecencyThenId } from "./by-recency.ts";

test("newest first, and the id decides a tie", () => {
  const rows = [
    { atMs: 1, id: "a" },
    { atMs: 2, id: "b" },
    { atMs: 2, id: "B" },
  ];
  expect(rows.sort(byRecencyThenId).map((r) => r.id)).toEqual(["B", "b", "a"]);
});
