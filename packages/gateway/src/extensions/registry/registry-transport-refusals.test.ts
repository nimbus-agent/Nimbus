import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { resolveRegistryLocation, resolveRegistryResource } from "./registry-transport.ts";

const DEV = { production: false };

describe("registry location refusals", () => {
  test.each([
    ["   ", "empty registry location"],
    ["\\reg", "registry path must be absolute on a local drive"],
    ["https://", "registry location is not a valid URL"],
  ])("refuses %j", (url, message) => {
    expect(() => resolveRegistryLocation(url, DEV)).toThrow(message);
  });
});

describe("registry resource refusals", () => {
  test.each(["../index.json", "a//b", "./index.json"])("refuses the resource path %j", (rel) => {
    expect(() => resolveRegistryResource({ kind: "local", root: tmpdir() }, rel)).toThrow(
      "registry resource path is not an allowed shape",
    );
  });
});
