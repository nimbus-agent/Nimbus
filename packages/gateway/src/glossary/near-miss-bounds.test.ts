import { describe, expect, test } from "bun:test";
import { findNearMisses } from "./near-miss.ts";

describe("findNearMisses bounds", () => {
  test("never lists the term itself, and skips keys too long or too different to be a slip", () => {
    expect(findNearMisses("cdr", ["cdr", "cdn", "cdrlong", "xyz", "cd"])).toEqual(["cdn", "cd"]);
  });

  test("stops at the limit, keeping the order it was given", () => {
    expect(findNearMisses("cdr", ["cda", "cdb", "cdc"], 2)).toEqual(["cda", "cdb"]);
  });
});
