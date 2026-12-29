import { expect, test } from "bun:test";
import { finiteOrZero, optBoolean, optNumber, optString, stringOrEmpty } from "./json-fields.ts";

test("a field of another kind is not there", () => {
  const o = { s: "", n: 0, b: false, x: null };
  const keys = ["s", "n", "b", "x", "none"];
  expect(keys.map((k) => optString(o, k))).toEqual([
    "",
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
  expect(keys.map((k) => optNumber(o, k))).toEqual([undefined, 0, undefined, undefined, undefined]);
  expect(keys.map((k) => optBoolean(o, k))).toEqual([
    undefined,
    undefined,
    false,
    undefined,
    undefined,
  ]);
  expect(stringOrEmpty({ s: "a" }, "s")).toBe("a");
  expect(stringOrEmpty({ s: 1 }, "s")).toBe("");
});

test("finiteOrZero", () => {
  expect([3, Number.NaN, Infinity, "3", null].map(finiteOrZero)).toEqual([3, 0, 0, 0, 0]);
});
