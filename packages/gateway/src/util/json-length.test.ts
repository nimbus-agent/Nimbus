import { expect, test } from "bun:test";
import { jsonLength } from "./json-length.ts";

test("what cannot be encoded is longer than any limit", () => {
  const loop: Record<string, unknown> = {};
  loop["self"] = loop;
  expect(["ab", undefined, { a: 1 }].map(jsonLength)).toEqual([4, 0, 7]);
  expect([loop, 1n].map(jsonLength)).toEqual([Infinity, Infinity]);
});
