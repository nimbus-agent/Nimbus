import { expect, test } from "bun:test";
import { cutList, moreLine } from "./cut-list.ts";

test("a cut list keeps its total and says what it left out", () => {
  const cut = cutList([1, 2, 3], 2, String);
  expect(cut).toEqual({ rows: ["1", "2"], total: 3 });
  expect(moreLine(cut)).toEqual(["- and 1 more"]);
  expect(moreLine(cutList([1, 2], 2, String))).toEqual([]);
});
