import { describe, expect, test } from "bun:test";
import { asRecord, isRecord, parseJsonObject } from "./json-object.ts";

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
