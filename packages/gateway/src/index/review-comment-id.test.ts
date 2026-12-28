import { describe, expect, test } from "bun:test";
import { itemPrimaryKey } from "./item-key.ts";
import { reviewCommentExternalId, reviewReplyTargetId } from "./review-comment-id.ts";

describe("review comment ids", () => {
  test("a reply target is the sibling comment's item id, from a number or a numeric string", () => {
    const expected = itemPrimaryKey("github", reviewCommentExternalId("o/r#1", 42));
    expect(expected).toContain("o/r#1#comment-42");
    expect(reviewReplyTargetId("github", "o/r#1", 42)).toBe(expected);
    expect(reviewReplyTargetId("github", "o/r#1", "42")).toBe(expected);
  });

  test("anything else names no comment", () => {
    for (const bad of [undefined, null, {}, "4a", "", "1".repeat(17), -1, 1.5, "9".repeat(16)]) {
      expect(reviewReplyTargetId("github", "o/r#1", bad)).toBeNull();
    }
  });
});
