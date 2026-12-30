import { describe, expect, test } from "bun:test";
import { asBroadcastParams } from "./broadcast-params.ts";

describe("asBroadcastParams", () => {
  test("an object is passed through as the same reference", () => {
    const o = { a: 1 };
    expect(asBroadcastParams(o)).toBe(o);
  });

  test("anything that is not an object becomes an empty record", () => {
    for (const v of [null, undefined, "s", 7, true]) expect(asBroadcastParams(v)).toEqual({});
  });
});
