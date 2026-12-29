import { expect, test } from "bun:test";
import { blake3Hex } from "./blake3-hex.ts";

test("the published value for an empty input", () => {
  expect(blake3Hex("")).toBe("af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262");
});
