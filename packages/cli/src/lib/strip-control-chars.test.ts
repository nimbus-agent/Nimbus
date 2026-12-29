import { expect, test } from "bun:test";
import { stripControlChars, stripControlCharsKeepLines } from "./strip-control-chars.ts";

test("escape sequences lose their control character", () => {
  expect(stripControlChars("a\u001b[31mb\u009bc\u007f\n")).toBe("a[31mbc");
});

test("line by line: the breaks stay, whichever kind the text came with", () => {
  expect(stripControlCharsKeepLines("a\u001b\r\n\nb\t")).toBe("a\n\nb");
});
