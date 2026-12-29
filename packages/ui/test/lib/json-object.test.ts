import { describe, expect, it } from "vitest";
import { isRecord, stringsIn } from "../../src/lib/json-object";

describe("reading a reply", () => {
  it("null and a list are no record", () => {
    expect(isRecord({})).toBe(true);
    for (const v of [null, undefined, [], "a", 1]) expect(isRecord(v)).toBe(false);
  });

  it("only the texts of a list", () => {
    expect(stringsIn(["a", 1, "", null])).toEqual(["a", ""]);
    expect(stringsIn("a")).toEqual([]);
  });
});
