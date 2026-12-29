import { expect, test } from "bun:test";
import { storedColumns } from "./stored-columns.ts";

test("a list or nothing", () => {
  expect(storedColumns('[{"name":"a"}]') as unknown).toEqual([{ name: "a" }]);
  for (const text of [null, "", "{}", "["]) expect(storedColumns(text)).toBeNull();
});
