import { describe, expect, test } from "bun:test";
import { guardHash } from "./guard-hash.ts";

const salt = new Uint8Array(32).fill(7);

describe("guardHash", () => {
  test("same inputs give equal 32-byte hashes", () => {
    const a = guardHash(salt, "email", "jane@x.com");
    expect(a).toHaveLength(32);
    expect(a).toEqual(guardHash(salt, "email", "jane@x.com"));
  });
  test("a different kind gives a different hash", () => {
    expect(guardHash(salt, "email", "x")).not.toEqual(guardHash(salt, "name", "x"));
  });
  test("a different salt gives a different hash", () => {
    expect(guardHash(salt, "email", "x")).not.toEqual(
      guardHash(new Uint8Array(32).fill(8), "email", "x"),
    );
  });
});
