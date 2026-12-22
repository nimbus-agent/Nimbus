import { describe, expect, it } from "bun:test";

import { tableLines } from "./table.ts";

describe("tableLines", () => {
  it("pads each column to its widest cell and trims the end of every line", () => {
    const lines = tableLines(
      ["id", "name"],
      [
        ["github", "GitHub"],
        ["a", ""],
      ],
    );
    expect(lines).toEqual(["id      name", "github  GitHub", "a"]);
  });

  it("prints the header alone when there are no rows", () => {
    expect(tableLines(["id", "name"], [])).toEqual(["id  name"]);
  });

  it("keeps a row shorter than the header", () => {
    expect(tableLines(["id", "name", "category"], [["x"]])).toEqual(["id  name  category", "x"]);
  });

  it("leaves a cell beyond the header unpadded", () => {
    expect(tableLines(["a"], [["1", "extra"]])).toEqual(["a", "1  extra"]);
  });
});
