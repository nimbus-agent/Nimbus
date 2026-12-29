import { describe, expect, test } from "bun:test";
import {
  asRecord,
  isPlainObject,
  isRecord,
  ownValue,
  ownValueOfAny,
  parseJsonObject,
  recordOrEmpty,
} from "./json-object.ts";

describe("isRecord", () => {
  test("holds for every object but null and an array", () => {
    for (const v of [{}, { a: 1 }, Object.create(null), new Date(0), new Map()]) {
      expect(isRecord(v)).toBe(true);
    }
    for (const v of [
      null,
      undefined,
      [],
      [{}],
      "x",
      "",
      0,
      7,
      true,
      10n,
      () => ({}),
      Symbol("s"),
    ]) {
      expect(isRecord(v)).toBe(false);
    }
  });
});

describe("asRecord", () => {
  test("answers the same object, or undefined for anything isRecord refuses", () => {
    const o = { a: 1 };
    expect(asRecord(o)).toBe(o);
    for (const v of [null, undefined, [], "x", 7]) expect(asRecord(v)).toBeUndefined();
  });
});

describe("parseJsonObject", () => {
  test("answers the object it parsed", () => {
    expect(parseJsonObject('{"a":1,"b":{"c":"é"}}')).toEqual({ a: 1, b: { c: "é" } });
  });

  test("answers null for anything that is not a JSON object", () => {
    for (const raw of [null, "", "not json", "{", "[1,2]", "7", '"text"', "null", "true"]) {
      expect(parseJsonObject(raw)).toBeNull();
    }
  });
});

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

test("recordOrEmpty: an object as it is, anything else without fields", () => {
  const value = { a: 1 };
  expect(recordOrEmpty(value)).toBe(value);
  for (const v of [null, undefined, 1, "a", [1]]) expect(recordOrEmpty(v)).toEqual({});
});

describe("own entries", () => {
  const table: Readonly<Record<string, number>> = { a: 1 };

  test("what the prototype holds is no entry", () => {
    expect(ownValue(table, "a")).toBe(1);
    for (const key of ["b", "constructor", "__proto__"]) {
      expect(ownValue(table, key)).toBeUndefined();
      expect(ownValueOfAny(table, key)).toBeUndefined();
    }
  });

  test("a value that is no object has none", () => {
    expect(ownValueOfAny(table, "a")).toBe(1);
    expect(ownValueOfAny(["x"], "0")).toBe("x");
    for (const v of [null, undefined, "a", 7]) expect(ownValueOfAny(v, "length")).toBeUndefined();
  });
});
