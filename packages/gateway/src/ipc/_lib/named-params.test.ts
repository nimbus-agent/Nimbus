import { describe, expect, test } from "bun:test";

import { namedParamReaders } from "./named-params.ts";

class Refusal extends Error {}
const { objectParams, optText } = namedParamReaders((m) => new Refusal(m));

describe("objectParams", () => {
  test("an absent payload is an empty one", () => {
    expect(objectParams("x.list", undefined, ["a"])).toEqual({});
  });

  test("an allowed payload comes back as given", () => {
    const params = { a: 1 };
    expect(objectParams("x.list", params, ["a"])).toBe(params);
  });

  test("anything but a plain object is refused with the caller's own error", () => {
    for (const bad of [null, 1, "a", []]) {
      expect(() => objectParams("x.list", bad, ["a"])).toThrow(Refusal);
      expect(() => objectParams("x.list", bad, ["a"])).toThrow("x.list requires an object payload");
    }
  });

  test("a key outside the allowed list is refused by name", () => {
    expect(() => objectParams("x.list", { b: 1 }, ["a"])).toThrow('x.list: unknown parameter "b"');
  });
});

describe("optText", () => {
  const REFUSAL = "x.list: a must be a non-empty string up to 256 characters";

  test("absent is undefined, and a value is trimmed", () => {
    expect(optText("x.list", {}, "a")).toBeUndefined();
    expect(optText("x.list", { a: "  v  " }, "a")).toBe("v");
    expect(optText("x.list", { a: "v".repeat(256) }, "a")).toBe("v".repeat(256));
  });

  test("a non-string, blank or over-long value is refused", () => {
    for (const bad of [1, null, "", "   ", "v".repeat(257)]) {
      expect(() => optText("x.list", { a: bad }, "a")).toThrow(REFUSAL);
    }
  });
});
