import { describe, expect, test } from "bun:test";
import { asOptionalRecord, asRecord, isRecord, requireRecord } from "./json-object.ts";

describe("asRecord", () => {
  test("passes an object through", () => {
    const value = { a: 1 };
    expect(asRecord(value)).toBe(value);
  });

  test.each([null, undefined, 1, "a", [1]])("reads %p as empty", (value) => {
    expect(asRecord(value)).toEqual({});
  });
});

describe("asOptionalRecord", () => {
  test("passes an object through", () => {
    const value = { a: 1 };
    expect(asOptionalRecord(value)).toBe(value);
  });

  test.each([null, undefined, 1, "a", [1]])("has no record for %p", (value) => {
    expect(asOptionalRecord(value)).toBeUndefined();
  });
});

test("isRecord and requireRecord: an object, but no array and no null", () => {
  const value = { a: 1 };
  expect(isRecord(value)).toBe(true);
  expect(requireRecord(value, "reply")).toBe(value);
  for (const v of [null, undefined, 1, "a", [1]]) {
    expect(isRecord(v)).toBe(false);
    expect(() => requireRecord(v, "reply")).toThrow("malformed reply");
  }
});
