import { describe, expect, test } from "bun:test";
import { parseJsonObject } from "./json-object.ts";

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
