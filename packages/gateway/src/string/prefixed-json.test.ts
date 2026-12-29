import { expect, test } from "bun:test";
import { prefixedJson } from "./prefixed-json.ts";

test("the JSON can be read back after the prefix", () => {
  const text = prefixedJson("nimbus-x1:", { a: "\u00fc?>" });
  expect(text).toMatch(/^nimbus-x1:[A-Za-z0-9_-]+$/);
  expect(JSON.parse(Buffer.from(text.slice(10), "base64url").toString("utf8"))).toEqual({
    a: "\u00fc?>",
  });
});
