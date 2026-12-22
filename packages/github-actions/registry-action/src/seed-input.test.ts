import { describe, expect, test } from "bun:test";
import { parseSeedInput } from "./seed-input.ts";

const SEED = Buffer.alloc(32, 7).toString("base64");

describe("parseSeedInput", () => {
  test("returns the 32 bytes, ignoring surrounding whitespace", () => {
    expect(parseSeedInput(`  ${SEED}\n`, "no")).toEqual(new Uint8Array(32).fill(7));
  });

  test.each([
    ["empty", ""],
    ["a shorter key", Buffer.alloc(31).toString("base64")],
    ["a longer key", Buffer.alloc(33).toString("base64")],
    ["url-safe characters", `${"-".repeat(43)}=`],
    ["no padding", SEED.slice(0, -1)],
    ["non-ASCII text", "é".repeat(44)],
  ])("refuses %s with the caller's message, not the value", (_name, raw) => {
    expect(() => parseSeedInput(raw, "input refused")).toThrow(new Error("input refused"));
  });
});
