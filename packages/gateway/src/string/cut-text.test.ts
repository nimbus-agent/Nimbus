import { expect, test } from "bun:test";
import { cutText, cutWithEllipsis } from "./cut-text.ts";

test("a text at the limit stays whole", () => {
  expect(cutText("abc", 3)).toBe("abc");
  expect(cutWithEllipsis("abc", 3)).toBe("abc");
});

test("a longer one is cut, and only one of the two says so", () => {
  expect(cutText("abcd", 3)).toBe("abc");
  expect(cutWithEllipsis("abcd", 3)).toBe("abc…");
});
