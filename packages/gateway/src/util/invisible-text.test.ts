import { describe, expect, test } from "bun:test";
import { showInvisible } from "./invisible-text.ts";

describe("showInvisible", () => {
  test("a hidden character becomes a visible escape, in lower case", () => {
    expect(showInvisible(`a${String.fromCodePoint(0x200b)}b`)).toBe(String.raw`a\u200bb`);
    expect(showInvisible(`a${String.fromCodePoint(0x7f)}b`)).toBe(String.raw`a\u007fb`);
  });

  test("a tag character, above the BMP, is written with braces", () => {
    expect(showInvisible(`a${String.fromCodePoint(0xe0041)}b`)).toBe(String.raw`a\u{e0041}b`);
  });

  test("line breaks, accents and emoji stay as they are", () => {
    const text = `caf${String.fromCodePoint(0xe9)}\nnext ${String.fromCodePoint(0x1f600)}`;
    expect(showInvisible(text)).toBe(text);
  });
});
