import { describe, expect, test } from "bun:test";
import {
  booleanFieldOrNull,
  finiteFieldOrNull,
  finiteOrNull,
  finiteOrUndefined,
  integerOrNull,
  isNonNegativeInteger,
  isStringArray,
  nonEmptyTextsIn,
  positiveIntegerOrNull,
  stringArrayFromJson,
  stringArrayOrUndefined,
  textFieldOrNull,
  textOrNull,
  textsIn,
  textsInJson,
} from "./json-values.ts";

const NO_NUMBER = [undefined, null, "1", Number.NaN, Infinity, -Infinity, true, {}, [1], 1n];

describe("numbers", () => {
  test.each(NO_NUMBER.map((v) => [v]))("%p is none", (v) => {
    expect(finiteOrNull(v)).toBeNull();
    expect(finiteOrUndefined(v)).toBeUndefined();
    expect(integerOrNull(v)).toBeNull();
    expect(positiveIntegerOrNull(v)).toBeNull();
    expect(isNonNegativeInteger(v)).toBe(false);
    expect(finiteFieldOrNull({ a: v }, "a")).toBeNull();
  });

  test("0 and a negative number are numbers like any other", () => {
    expect([0, -1.5].map(finiteOrNull)).toEqual([0, -1.5]);
    expect([0, -1.5].map(finiteOrUndefined)).toEqual([0, -1.5]);
    expect(finiteFieldOrNull({ a: 0 }, "a")).toBe(0);
  });

  test("whole, positive, not negative", () => {
    const some = [-1, 0, 1, 1.5, 2 ** 53];
    expect(some.map(integerOrNull)).toEqual([-1, 0, 1, null, 2 ** 53]);
    expect(some.map(positiveIntegerOrNull)).toEqual([null, null, 1, null, null]);
    expect(some.map(isNonNegativeInteger)).toEqual([false, true, true, false, true]);
  });
});

test("a text with something in it, and a boolean that is one", () => {
  expect(["a", " ", "", 1, null].map(textOrNull)).toEqual(["a", " ", null, null, null]);
  expect(textFieldOrNull({ a: "x" }, "a")).toBe("x");
  expect(textFieldOrNull({}, "a")).toBeNull();
  expect(booleanFieldOrNull({ a: false }, "a")).toBe(false);
  expect(booleanFieldOrNull({ a: "false" }, "a")).toBeNull();
});

describe("lists of texts", () => {
  const mixed = ["a", 1, "", null, "b"];

  test("whole or nothing", () => {
    expect(isStringArray(["a", ""])).toBe(true);
    expect(isStringArray([])).toBe(true);
    expect(stringArrayOrUndefined(["a"])).toEqual(["a"]);
    for (const v of [mixed, "a", null, { length: 0 }]) {
      expect(isStringArray(v)).toBe(false);
      expect(stringArrayOrUndefined(v)).toBeUndefined();
    }
  });

  test("only the texts", () => {
    expect(textsIn(mixed)).toEqual(["a", "", "b"]);
    expect(nonEmptyTextsIn(mixed)).toEqual(["a", "b"]);
    expect(textsIn("a")).toEqual([]);
  });

  test("from a JSON text", () => {
    expect(textsInJson(JSON.stringify(mixed))).toEqual(["a", "", "b"]);
    expect(stringArrayFromJson('["a"]')).toEqual(["a"]);
    expect(stringArrayFromJson(JSON.stringify(mixed))).toBeUndefined();
    for (const damaged of ["", "[", "{}"]) {
      expect(textsInJson(damaged)).toEqual([]);
      expect(stringArrayFromJson(damaged)).toBeUndefined();
    }
  });
});
