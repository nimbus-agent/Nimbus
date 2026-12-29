import { describe, expect, test } from "bun:test";
import {
  booleanFieldOrNull,
  finiteFieldOrNull,
  finiteOrNull,
  finiteOrUndefined,
  firstTextIn,
  integerOrNull,
  isNonNegativeInteger,
  isStringArray,
  nonBlankField,
  nonBlankFieldOrNull,
  nonEmptyTextsIn,
  numberOrNumericText,
  positiveIntegerOrNull,
  stringArrayFromJson,
  stringArrayOrUndefined,
  textFieldOrNull,
  textOrNull,
  textsIn,
  textsInJson,
  wholeOrZero,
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

test("a field of white space is no value, and a real one stays as it is", () => {
  const r = { a: " x ", b: " \n", c: "", d: 1 };
  expect(["a", "b", "c", "d", "e"].map((k) => nonBlankFieldOrNull(r, k))).toEqual([
    " x ",
    null,
    null,
    null,
    null,
  ]);
  expect(nonBlankField(r, "a")).toBe(" x ");
  expect(nonBlankField(r, "b")).toBeUndefined();
});

test("wholeOrZero never answers below 0, a fraction or something that is not finite", () => {
  expect([2.9, 0, -3, Number.NaN, Infinity].map(wholeOrZero)).toEqual([2, 0, 0, 0, 0]);
});

test("firstTextIn passes over what is no text", () => {
  expect(firstTextIn([1, "", "b", "c"])).toBe("b");
  for (const v of [[], [""], "b", null]) expect(firstTextIn(v)).toBeNull();
});

test("numberOrNumericText", () => {
  expect([0, "1234", " 5 ", "1e3"].map(numberOrNumericText)).toEqual([0, 1234, 5, 1000]);
  for (const v of ["", " ", "x", "Infinity", Number.NaN, null, true]) {
    expect(numberOrNumericText(v)).toBeNull();
  }
});
