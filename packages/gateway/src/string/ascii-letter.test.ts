import { expect, test } from "bun:test";
import { isAsciiLetterCode } from "./ascii-letter.ts";

test("the letters and nothing beside them", () => {
  const letters = Array.from({ length: 256 }, (_, c) => c)
    .filter(isAsciiLetterCode)
    .map((c) => String.fromCharCode(c))
    .join("");
  expect(letters).toBe("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz");
});
