import { describe, expect, test } from "bun:test";
import { asRecord } from "./as-record.ts";

describe("asRecord", () => {
  test("passes an object through", () => {
    const value = { a: 1 };
    expect(asRecord(value)).toBe(value);
  });

  test.each([null, undefined, 1, "a", [1]])("reads %p as empty", (value) => {
    expect(asRecord(value)).toEqual({});
  });
});
