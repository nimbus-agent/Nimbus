import { expect, test } from "bun:test";
import { hasControlChar } from "./control-char.ts";

test("C0 and DEL, nothing above", () => {
  expect(["a\u0000", "\n", "\u001f", "\u007f"].map(hasControlChar)).toEqual([
    true,
    true,
    true,
    true,
  ]);
  expect(["", " ", "a b", "\u0080", "\u{1f600}"].map(hasControlChar)).toEqual([
    false,
    false,
    false,
    false,
    false,
  ]);
});
