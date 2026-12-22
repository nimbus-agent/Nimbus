import { describe, expect, it } from "bun:test";
import { tableLines } from "./table.ts";

describe("tableLines", () => {
  it("pads each column to its widest cell and trims the end of every line", () => {
    expect(
      tableLines(
        ["id", "name"],
        [
          ["a-long-id", "x"],
          ["b", ""],
        ],
      ),
    ).toEqual(["id         name", "a-long-id  x", "b"]);
  });

  it("prints the header alone when there are no rows", () => {
    expect(tableLines(["id", "name"], [])).toEqual(["id  name"]);
  });

  it("keeps a row shorter than the header", () => {
    expect(tableLines(["a", "b"], [["only"]])).toEqual(["a     b", "only"]);
  });

  it("leaves a cell beyond the header unpadded", () => {
    expect(tableLines(["a"], [["x", "extra"]])).toEqual(["a", "x  extra"]);
  });
});
