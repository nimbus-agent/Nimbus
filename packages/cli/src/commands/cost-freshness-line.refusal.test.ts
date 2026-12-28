import { describe, expect, test } from "bun:test";

import { refusedWithoutCostData } from "./cost-freshness-line.ts";

const ESC = String.fromCharCode(27);

function said(view: Parameters<typeof refusedWithoutCostData>[0]) {
  const err: string[] = [];
  const refused = refusedWithoutCostData(view, (s) => err.push(s));
  return { refused, err };
}

describe("refusedWithoutCostData", () => {
  test("a refused config is named, without control characters and cut to 200", () => {
    const configError = `${ESC}${"a".repeat(250)}`;
    expect(said({ configError, empty: true })).toEqual({
      refused: true,
      err: [`The [cost] config is refused, so no rule applies: ${"a".repeat(200)}\n`],
    });
  });

  test("a view with rows and a good config says nothing", () => {
    expect(said({ configError: null, empty: false })).toEqual({ refused: false, err: [] });
  });
});
