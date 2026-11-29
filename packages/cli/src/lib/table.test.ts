import { describe, expect, it } from "bun:test";

import { renderTable } from "./table.ts";

describe("renderTable", () => {
  it("sizes each column to its longest cell plus a two-space gap and leaves the last unpadded", () => {
    const lines = renderTable(
      ["Name", "Kind", "Note"],
      [
        ["a", "long-kind-value", "x"],
        ["much-longer-name", "k", "y"],
      ],
    );
    expect(lines[0]).toBe("Name              Kind             Note");
    expect(lines[1]).toBe("-".repeat((lines[0] ?? "").length));
    expect(lines[2]).toBe("a                 long-kind-value  x");
    expect(lines[3]).toBe("much-longer-name  k                y");
    for (const l of lines) expect(l).toBe(l.trimEnd());
  });

  it("renders a header-only table and treats short rows as empty cells", () => {
    expect(renderTable(["A", "B"], [])).toEqual(["A  B", "----"]);
    expect(renderTable(["A", "B"], [["only"]])[2]).toBe("only  ");
  });
});
