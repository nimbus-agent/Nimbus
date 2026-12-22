import { describe, expect, test } from "bun:test";

import { depsPlain, depsTitleLink, inertHtml } from "./deps-text.ts";

describe("inertHtml", () => {
  test("backslash-escapes every < and &", () => {
    expect(inertHtml("<script>&#8238;</script>")).toBe("\\<script>\\&#8238;\\</script>");
  });
});

describe("depsPlain", () => {
  test("caps at 80 characters by default", () => {
    const out = depsPlain("a".repeat(100));
    expect(out).toBe(`${"a".repeat(80)}…`);
  });

  test("caps at the given max, and the HTML escape survives the base helper", () => {
    expect(depsPlain("<b>bold</b> & more", 5)).toBe("\\<b>bo…");
    expect(depsPlain("a & b", 20)).toBe("a \\& b");
  });
});

describe("depsTitleLink", () => {
  test("a short title is linked to an https url, backticks dropped", () => {
    expect(depsTitleLink("Bump `lodash`", "https://github.com/o/r/pull/1")).toBe(
      "[Bump lodash](https://github.com/o/r/pull/1)",
    );
  });

  test("a title over 120 characters is capped before linking", () => {
    const out = depsTitleLink("x".repeat(130), null);
    expect(out).toBe(`${"x".repeat(120)}…`);
  });

  test("a title over the given max is capped; a non-http url leaves it plain and inert", () => {
    expect(depsTitleLink("<img> & title", "javascript:alert(1)", 6)).toBe("\\<img> …");
    expect(depsTitleLink("exactly", null, 7)).toBe("exactly");
  });
});
