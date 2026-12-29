import { expect, test } from "bun:test";
import { isErrno } from "./errno.ts";

test("by the code, whatever kind of object it is", () => {
  expect(isErrno(Object.assign(new Error("x"), { code: "ENOENT" }), "ENOENT")).toBe(true);
  for (const e of [null, "ENOENT", new Error("ENOENT"), { code: "EPERM" }]) {
    expect(isErrno(e, "ENOENT")).toBe(false);
  }
});
