import { describe, expect, it } from "bun:test";
import { parseServiceFlag } from "./parse-service-flag.ts";

describe("parseServiceFlag", () => {
  it("trims the value", () => {
    expect(parseServiceFlag("  payments ")).toBe("payments");
  });

  it.each([undefined, "", "   "])("refuses %p", (raw) => {
    expect(() => parseServiceFlag(raw)).toThrow("--service requires a non-empty value");
  });
});
