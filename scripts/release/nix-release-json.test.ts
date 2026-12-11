import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { nixRelease, renderNixRelease, sriFromHex } from "./nix-release-json.ts";

const hex = (s: string) => createHash("sha256").update(s).digest("hex");
const SUMS = [
  `${hex("linux")}  nimbus-headless-linux-amd64-v12.6.0.tar.gz`,
  `${hex("intel")}  nimbus-headless-macos-x64.tar.gz`,
  `${hex("arm")}  nimbus-headless-macos-arm64.tar.gz`,
  `${hex("win")}  nimbus-headless-windows-x64.zip`,
].join("\n");

describe("nix/release.json", () => {
  test("names each system's archive with its SRI hash", () => {
    const r = nixRelease("12.6.0", SUMS);
    expect(r.version).toBe("12.6.0");
    expect(Object.keys(r.assets)).toEqual(["x86_64-linux", "x86_64-darwin", "aarch64-darwin"]);
    expect(r.assets["x86_64-linux"]).toEqual({
      url: "https://github.com/nimbus-agent/Nimbus/releases/download/v12.6.0/nimbus-headless-linux-amd64-v12.6.0.tar.gz",
      hash: `sha256-${createHash("sha256").update("linux").digest("base64")}`,
    });
    expect(r.assets["aarch64-darwin"]?.url.endsWith("/nimbus-headless-macos-arm64.tar.gz")).toBe(
      true,
    );
  });

  test("the SRI is the same digest as the hex", () => {
    const h = hex("x");
    expect(Buffer.from(sriFromHex(h).slice(7), "base64").toString("hex")).toBe(h);
    expect(sriFromHex(h)).toMatch(/^sha256-[A-Za-z0-9+/]{43}=$/);
    expect(() => sriFromHex("abc")).toThrow();
  });

  test("a missing archive or a prerelease version is refused", () => {
    expect(() => nixRelease("12.6.0", SUMS.split("\n").slice(1).join("\n"))).toThrow(/linux-amd64/);
    expect(() => nixRelease("12.6.0-rc.1", SUMS)).toThrow(/release version/);
  });

  test("renders one key per line, ending in a newline", () => {
    const text = renderNixRelease(nixRelease("12.6.0", SUMS));
    expect(text.endsWith("}\n")).toBe(true);
    expect(text.split("\n").filter((l) => l.includes('"hash"'))).toHaveLength(3);
    expect(JSON.parse(text)).toEqual(nixRelease("12.6.0", SUMS));
  });
});
