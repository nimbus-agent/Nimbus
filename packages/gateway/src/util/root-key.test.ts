import { expect, test } from "bun:test";
import { rootKey } from "./root-key.ts";

test("stored in cursors, so the value must never change", () => {
  expect(rootKey("/work/repo")).toBe("ddc5e473a09bd156");
});
