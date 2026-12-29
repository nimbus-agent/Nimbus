import { describe, expect, test } from "bun:test";

import {
  dropEdgeSlashes,
  dropTrailingSlashes,
  stripTrailingSlashes,
  trimTrailingSlash,
} from "./strip-trailing-slashes.ts";

describe("dropTrailingSlashes", () => {
  test("removes only the run at the end", () => {
    expect(dropTrailingSlashes("a/b///")).toBe("a/b");
    expect(dropTrailingSlashes("a//b")).toBe("a//b");
    expect(dropTrailingSlashes("/")).toBe("");
    expect(dropTrailingSlashes("")).toBe("");
    expect(dropTrailingSlashes(" a/ ")).toBe(" a/ ");
  });

  test("a long run of slashes in the middle stays fast", () => {
    const started = performance.now();
    expect(dropTrailingSlashes(`a${"/".repeat(100_000)}b`)).toBe(`a${"/".repeat(100_000)}b`);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("dropEdgeSlashes", () => {
  test("removes the leading and the trailing run, the same as /^\\/+|\\/+$/g", () => {
    for (const input of ["", "/", "//", "/a/", "///a/b///", "a", "a//b", "/a//b/", "x/"]) {
      expect(dropEdgeSlashes(input)).toBe(input.replace(/^\/+|\/+$/g, ""));
    }
  });

  test("a long run of slashes in the middle stays fast", () => {
    const started = performance.now();
    expect(dropEdgeSlashes(`/a${"/".repeat(100_000)}b/`)).toBe(`a${"/".repeat(100_000)}b`);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("stripTrailingSlashes", () => {
  test("trims whitespace as well", () => {
    expect(stripTrailingSlashes(" https://x/// ")).toBe("https://x");
  });
});

test("trimTrailingSlash takes one slash, never more", () => {
  expect(["a/", "a//", "a", "/"].map(trimTrailingSlash)).toEqual(["a", "a/", "a", ""]);
});
