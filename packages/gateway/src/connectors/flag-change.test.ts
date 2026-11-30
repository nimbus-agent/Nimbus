import { describe, expect, test } from "bun:test";
import { type FlagChange, recordFlagChange } from "./flag-change.ts";

describe("recordFlagChange", () => {
  test("keeps the latest time and a sorted unique environment list", () => {
    const m = new Map<string, FlagChange>();
    recordFlagChange(m, "a", "prod", 5);
    recordFlagChange(m, "a", "dev", 9);
    recordFlagChange(m, "a", "prod", null);
    recordFlagChange(m, "a", "prod", Number.NaN);
    expect(m.get("a")).toEqual({ updatedAtMs: 9, environments: ["dev", "prod"] });
  });

  test("a null first time is replaced by a later number", () => {
    const m = new Map<number, FlagChange>();
    recordFlagChange(m, 1, "Production", null);
    expect(m.get(1)).toEqual({ updatedAtMs: null, environments: ["Production"] });
    recordFlagChange(m, 1, "Production", 42);
    expect(m.get(1)).toEqual({ updatedAtMs: 42, environments: ["Production"] });
  });

  test("an earlier time never lowers a later one", () => {
    const m = new Map<string, FlagChange>();
    recordFlagChange(m, "a", "e", 100);
    recordFlagChange(m, "a", "e", 50);
    expect(m.get("a")?.updatedAtMs).toBe(100);
  });
});
