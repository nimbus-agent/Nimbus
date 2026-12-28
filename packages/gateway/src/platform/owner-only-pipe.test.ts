import { describe, expect, test } from "bun:test";

import { pipeOwnerRule } from "./owner-only-pipe.ts";

describe("pipeOwnerRule (every platform)", () => {
  test("there is a rule on Windows only", () => {
    expect(pipeOwnerRule("linux")).toBeUndefined();
    expect(pipeOwnerRule("darwin")).toBeUndefined();
    // Not called here: the call is native, and this runs on Linux too.
    expect(typeof pipeOwnerRule("win32")).toBe("function");
  });
});
