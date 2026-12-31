import { describe, expect, test } from "bun:test";
import { noteLines } from "./notes.ts";

describe("noteLines", () => {
  test("nothing for values without a note", () => {
    expect(noteLines([{}, { note: "" }, { note: 7 }])).toEqual([]);
  });

  test("each note once, without control characters", () => {
    expect(
      noteLines([{ note: "a\u001b[31m" }, {}, { note: "a\u001b[31m" }, { note: "b" }]),
    ).toEqual(["Note: a[31m", "Note: b"]);
  });
});
