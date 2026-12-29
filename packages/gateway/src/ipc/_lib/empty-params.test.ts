import { expect, test } from "bun:test";
import { isEmptyParams } from "./empty-params.ts";

test("nothing, null and {} are no parameters", () => {
  for (const v of [undefined, null, {}]) expect(isEmptyParams(v)).toBe(true);
  for (const v of [[], "", 0, { a: undefined }]) expect(isEmptyParams(v)).toBe(false);
});
