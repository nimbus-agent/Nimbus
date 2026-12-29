import { expect, test } from "bun:test";
import { canonicalSha256, sha256Hex } from "./sha256-hex.ts";

test("the published value of FIPS 180-2 for abc", () => {
  const abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  expect(sha256Hex("abc")).toBe(abc);
  expect(sha256Hex(new TextEncoder().encode("abc"))).toBe(abc);
});

test("a text counts as its UTF-8 bytes", () => {
  expect(sha256Hex("é…")).toBe(sha256Hex(new TextEncoder().encode("é…")));
});

test("canonicalSha256 does not depend on the order of the keys", () => {
  expect(canonicalSha256({ b: [2, 1], a: 1 })).toBe(sha256Hex('{"a":1,"b":[2,1]}'));
});
