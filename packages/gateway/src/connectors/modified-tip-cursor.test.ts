import { describe, expect, test } from "bun:test";
import { decodeTipCursor, encodeTipCursor } from "./modified-tip-cursor.ts";

describe("the folder walk cursor", () => {
  test('round-trips as `{"tip":n}`', () => {
    expect(encodeTipCursor({ tip: 42 })).toBe('{"tip":42}');
    expect(decodeTipCursor('{"tip":42}')).toEqual({ tip: 42 });
  });

  test("anything unreadable starts from the beginning", () => {
    for (const cursor of [null, "", "not json", "null", "{}", '{"tip":"42"}', "[1]"]) {
      expect(decodeTipCursor(cursor), String(cursor)).toEqual({ tip: 0 });
    }
  });
});
