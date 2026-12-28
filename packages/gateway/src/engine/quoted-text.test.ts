import { describe, expect, test } from "bun:test";
import { maskQuoted } from "./quoted-text.ts";

const masked = (text: string): string => maskQuoted(text).replaceAll("\0", "_");

describe("maskQuoted", () => {
  test.each([
    ['find "a b" now', "find _____ now"],
    [`find "in Alice's team" now`, "find _________________ now"],
    ["find 'Alice's team', now", "find ______________, now"],
    ["the devs' list and Dana's", "the devs' list and Dana's"],
    ['an unclosed "quote here', 'an unclosed "quote here'],
    ["(`x y`) and \u201cp q\u201d", "(_____) and _____"],
    ["", ""],
    // A quote mark inside a blanked quote opens nothing, and the next one after it does.
    [`"a 'b" c' d`, "______ c' d"],
    ['"a" "b"', "___ ___"],
  ])("%s", (text, expected) => {
    expect(masked(text)).toBe(expected);
  });

  test("long quoted text is blanked whole, and many unclosed quotes finish at once", () => {
    const long = `"${"only GitLab ".repeat(50)}"`;
    expect(maskQuoted(long)).toBe("\0".repeat(long.length));
    const many = " 'a".repeat(100_000);
    const started = performance.now();
    expect(maskQuoted(many)).toBe(many);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
