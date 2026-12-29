import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { canonicalDigest } from "./canonical-digest.ts";

test("the order of the keys does not count, a value does", () => {
  const expected = createHash("sha256").update('{"a":1,"b":[2]}').digest("hex");
  expect(canonicalDigest({ b: [2], a: 1 })).toBe(expected);
  expect(canonicalDigest({ b: [3], a: 1 })).not.toBe(expected);
});
