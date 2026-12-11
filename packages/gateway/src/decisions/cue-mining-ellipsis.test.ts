import { describe, expect, test } from "bun:test";

import { mineableText } from "./cue-mining.ts";

describe("mineableText - a truncated title", () => {
  const body = "Decide the login flow and the session length";

  test("a trailing three-dot or ellipsis tail, with its whitespace, is dropped before the prefix check", () => {
    for (const title of [
      "Decide the login flow...",
      "Decide the login flow ...  ",
      "Decide the login flow\u2026",
      "Decide the  login flow \u2026 ",
    ]) {
      expect(mineableText(title, body)).toBe(body);
    }
  });

  test("a title with no tail is kept whole", () => {
    expect(mineableText("Other title", body)).toBe(`Other title. ${body}`);
  });

  test("a long whitespace run before the end is handled in linear time", () => {
    const started = performance.now();
    mineableText(`T${" ".repeat(200_000)}x`, body);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
