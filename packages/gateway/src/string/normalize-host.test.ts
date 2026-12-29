import { expect, test } from "bun:test";
import { normalizeHost } from "./normalize-host.ts";

test("case and ONE trailing dot do not count", () => {
  expect(["API.Example.com.", "a..", "a", ""].map(normalizeHost)).toEqual([
    "api.example.com",
    "a.",
    "a",
    "",
  ]);
});
