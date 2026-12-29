import { describe, expect, test } from "bun:test";
import {
  extractArray,
  extractRecords,
  nonEmptyStringField,
  stringFieldOf,
} from "./unknown-record.ts";

describe("reading a vendor's unknown JSON", () => {
  test("an array field, or nothing when the shape is not that", () => {
    expect(extractArray({ rows: [1, "a"] }, "rows")).toEqual([1, "a"]);
    for (const parsed of [null, 3, "x", [], {}, { rows: {} }]) {
      expect(extractArray(parsed, "rows"), JSON.stringify(parsed)).toEqual([]);
    }
  });

  test("only the object entries count as records", () => {
    expect(extractRecords({ rows: [{ a: 1 }, null, 2, ["b"], { c: 3 }] }, "rows")).toEqual([
      { a: 1 },
      { c: 3 },
    ]);
  });

  test("an empty string field is absent", () => {
    expect(nonEmptyStringField({ id: "x" }, "id")).toBe("x");
    expect(nonEmptyStringField({ id: "" }, "id")).toBeUndefined();
    expect(nonEmptyStringField({ id: 4 }, "id")).toBeUndefined();
  });
});

test("stringFieldOf", () => {
  expect(stringFieldOf({ a: "x", b: 1 }, "a")).toBe("x");
  expect(stringFieldOf({ a: "x", b: 1 }, "b")).toBeUndefined();
  for (const v of [null, ["x"], "x"]) expect(stringFieldOf(v, "0")).toBeUndefined();
});
