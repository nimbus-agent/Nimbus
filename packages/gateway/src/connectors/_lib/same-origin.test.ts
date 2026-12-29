import { expect, test } from "bun:test";
import { isOnOrigin } from "./same-origin.ts";

test("scheme, host and port must match exactly", () => {
  const origin = "https://ghe.example.com";
  expect(isOnOrigin("https://ghe.example.com/a/b", origin)).toBe(true);
  for (const url of [
    "http://ghe.example.com/a",
    "https://ghe.example.com:8443/a",
    "https://ghe.example.com.evil.test/a",
    "/a/b",
    "",
  ]) {
    expect(isOnOrigin(url, origin)).toBe(false);
  }
});
