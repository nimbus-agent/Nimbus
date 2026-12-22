import { describe, expect, test } from "bun:test";
import { failText, providerReason } from "./failure-text.ts";

describe("failText", () => {
  test("turns control characters into spaces and cuts at 200", () => {
    expect(failText(new Error("a\nb\tc\u007fd"))).toBe("a b c d");
    expect(failText("x".repeat(201))).toBe("x".repeat(200));
    expect(failText(42)).toBe("42");
  });
});

describe("providerReason", () => {
  test("collapses control and invisible runs, and marks the cut at 300", () => {
    expect(providerReason(new Error("  a\r\n\u200bb\u2028c  "))).toBe("a b c");
    expect(providerReason("y".repeat(301))).toBe(`${"y".repeat(300)}…`);
    expect(providerReason("y".repeat(300))).toBe("y".repeat(300));
  });
});
