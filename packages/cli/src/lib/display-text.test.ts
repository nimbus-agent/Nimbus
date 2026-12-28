import { describe, expect, test } from "bun:test";

import { displayText } from "./display-text.ts";

const chr = (...codes: number[]): string => String.fromCharCode(...codes);

describe("displayText", () => {
  test("keeps the line breaks, turns tabs into spaces, drops controls and direction controls", () => {
    expect(displayText(`one${chr(0x1b)}[2J\r\n\ttwo${chr(0x202e)}`)).toBe("one[2J\n  two");
  });
});
