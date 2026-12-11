import { describe, expect, test } from "bun:test";
import { parseExtensionManifestForRegistry } from "./manifest.ts";

function parseWith(extra: Record<string, unknown>) {
  return parseExtensionManifestForRegistry(JSON.stringify({ id: "x", version: "1.0.0", ...extra }))
    .manifest;
}

describe("manifest contractVersions", () => {
  test("a declared list is carried onto the manifest", () => {
    expect(parseWith({ contractVersions: ["1"] }).contractVersions).toEqual(["1"]);
  });

  test("absent declaration leaves no key", () => {
    expect("contractVersions" in parseWith({})).toBe(false);
  });

  test("a malformed declaration refuses the manifest", () => {
    expect(() => parseWith({ contractVersions: [] })).toThrow(/contractVersions/);
  });

  test("a starter pack must not declare it", () => {
    expect(() =>
      parseWith({ kind: "starter-pack", dependsOn: { a: "^1.0.0" }, contractVersions: ["1"] }),
    ).toThrow(/starter pack must not declare contractVersions/);
  });
});
