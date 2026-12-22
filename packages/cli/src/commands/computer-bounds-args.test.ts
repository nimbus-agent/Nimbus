import { describe, expect, it } from "bun:test";
import { parseMaxActions, parseTimeoutMs } from "./computer-bounds-args.ts";

describe("computer session bounds", () => {
  it("reads a leading integer, as parseInt does", () => {
    expect(parseMaxActions("12", "U")).toBe(12);
    expect(parseMaxActions("3x", "U")).toBe(3);
    expect(parseTimeoutMs("30", "U")).toBe(30_000);
  });

  it.each(["0", "-1", "", "x"])("refuses %p with the lane's usage under it", (raw) => {
    expect(() => parseMaxActions(raw, "U")).toThrow("--max-actions must be a positive integer\nU");
    expect(() => parseTimeoutMs(raw, "U")).toThrow(
      "--timeout must be a positive integer (seconds)\nU",
    );
  });
});
