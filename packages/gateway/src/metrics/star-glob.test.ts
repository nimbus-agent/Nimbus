import { describe, expect, test } from "bun:test";

import { matchesStarGlob } from "./star-glob.ts";

describe("matchesStarGlob", () => {
  test("a glob without a star is an exact match", () => {
    expect(matchesStarGlob("a.b.c", "a.b.c")).toBe(true);
    expect(matchesStarGlob("a.b.c", "a.b.cd")).toBe(false);
    expect(matchesStarGlob("a.b.c", "xa.b.c")).toBe(false);
  });

  test("a star matches any run of characters, dots included, and the empty run", () => {
    expect(matchesStarGlob("analytics.payments.*", "analytics.payments.orders")).toBe(true);
    expect(matchesStarGlob("analytics.payments.*", "analytics.payments.")).toBe(true);
    expect(matchesStarGlob("analytics.*", "analytics.payments.orders.v2")).toBe(true);
    expect(matchesStarGlob("*.orders", "x.y.orders")).toBe(true);
  });

  test("the match is anchored at both ends", () => {
    expect(matchesStarGlob("a.*", "a")).toBe(false);
    expect(matchesStarGlob("*.orders", "x.orders.old")).toBe(false);
    expect(matchesStarGlob("pay*", "xpay")).toBe(false);
    expect(matchesStarGlob("*pay", "pay-x")).toBe(false);
  });

  test("literal segments must appear in order and not overlap", () => {
    expect(matchesStarGlob("a*b*c", "a-b-c")).toBe(true);
    expect(matchesStarGlob("a*b*c", "a-c-b")).toBe(false);
    expect(matchesStarGlob("a*b*c", "abc")).toBe(true);
    // The prefix and the suffix may not share characters.
    expect(matchesStarGlob("ab*ba", "aba")).toBe(false);
    expect(matchesStarGlob("ab*ba", "abba")).toBe(true);
    expect(matchesStarGlob("a*a*a", "aa")).toBe(false);
    expect(matchesStarGlob("a*a*a", "aaa")).toBe(true);
  });

  test("adjacent stars behave as one", () => {
    expect(matchesStarGlob("a**b", "axxb")).toBe(true);
    expect(matchesStarGlob("**", "anything")).toBe(true);
  });

  test("adversarial inputs finish in linear time (no regular expression is built)", () => {
    const manyStars = `${"*".repeat(10_000)}x`;
    const longKey = "a".repeat(100_000);
    const start = performance.now();
    expect(matchesStarGlob(manyStars, longKey)).toBe(false);
    expect(matchesStarGlob(`${"a*".repeat(100)}b`, longKey)).toBe(false);
    expect(matchesStarGlob("*a*a*a*a*a*a*a*a*a*a*a*a*b", "a".repeat(5_000))).toBe(false);
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});
