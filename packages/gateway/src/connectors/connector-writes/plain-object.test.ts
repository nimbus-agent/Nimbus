import { describe, expect, test } from "bun:test";
import { isPlainObject } from "./plain-object.ts";

describe("isPlainObject", () => {
  test("accepts an object literal and a null-prototype object", () => {
    expect(isPlainObject({})).toBe(true);
    expect(isPlainObject({ a: 1 })).toBe(true);
    expect(isPlainObject(Object.create(null))).toBe(true);
  });

  test("refuses everything else, a class instance and an inherited prototype included", () => {
    for (const v of [null, undefined, 1, "a", true, [], new Date(), new Map(), Object.create({})]) {
      expect(isPlainObject(v)).toBe(false);
    }
  });
});
