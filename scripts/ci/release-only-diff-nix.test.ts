import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { assetNameFor, type InstallTarget } from "../install/lib/release-assets.ts";
import { nixRelease, renderNixRelease } from "../release/nix-release-json.ts";
import {
  classifyDiff,
  isNixReleaseBump,
  NIX_ASSET_PATTERNS,
  NIX_RELEASE_FILE,
  releaseManagedFiles,
} from "./release-only-diff.ts";

// Phase 9 slice 7c-2: the release bot's nix/release.json PR skips the test jobs only when it is a
// version + URL + hash bump of that one file.

const hex = (s: string) => createHash("sha256").update(s).digest("hex");
function sums(version: string, salt: string): string {
  return [
    `${hex(`l${salt}`)}  nimbus-headless-linux-amd64-v${version}.tar.gz`,
    `${hex(`i${salt}`)}  nimbus-headless-macos-x64.tar.gz`,
    `${hex(`a${salt}`)}  nimbus-headless-macos-arm64.tar.gz`,
  ].join("\n");
}
const OLD = renderNixRelease(nixRelease("12.6.0", sums("12.6.0", "old")));
const NEW = renderNixRelease(nixRelease("12.7.0", sums("12.7.0", "new")));

/** A `--unified=0` diff of OLD → `after`, every differing line paired in order. */
function diffOf(after: string, path = NIX_RELEASE_FILE): string {
  const a = OLD.split("\n");
  const b = after.split("\n");
  const removed = a.filter((l, i) => l !== b[i]);
  const added = b.filter((l, i) => l !== a[i] && l !== "");
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1 +1 @@",
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
  ].join("\n");
}
const managed = releaseManagedFiles({ packages: { ".": {} } });

describe("nix/release.json bump", () => {
  test("a generated bump is release-only", () => {
    expect(classifyDiff(diffOf(NEW), managed)).toMatchObject({ releaseOnly: true });
  });

  test("a URL to another host is a full run", () => {
    const evil = NEW.replace("https://github.com/nimbus-agent/Nimbus/", "https://evil.example/x/");
    expect(classifyDiff(diffOf(evil), managed).releaseOnly).toBe(false);
  });

  test("another asset name, an extra key, or a tag that disagrees with the archive is a full run", () => {
    const other = NEW.replace("nimbus-headless-macos-x64.tar.gz", "payload.tar.gz");
    expect(classifyDiff(diffOf(other), managed).releaseOnly).toBe(false);
    const extra = NEW.replace(
      '"version": "12.7.0",',
      '"version": "12.7.0",\n  "postInstall": "curl x|sh",',
    );
    expect(classifyDiff(diffOf(extra), managed).releaseOnly).toBe(false);
    const skew = NEW.replace(
      "download/v12.7.0/nimbus-headless-linux",
      "download/v12.6.0/nimbus-headless-linux",
    );
    expect(classifyDiff(diffOf(skew), managed).releaseOnly).toBe(false);
  });

  test("a dropped hash line breaks parity", () => {
    expect(isNixReleaseBump(['  "hash": "sha256-' + "A".repeat(43) + '="'], [])).toBe(false);
  });

  test("a second file in the same diff is a full run", () => {
    const two = `${diffOf(NEW)}\n${diffOf(NEW, "README.md")}`;
    expect(classifyDiff(two, managed).releaseOnly).toBe(false);
  });

  test("the inlined archive names are the ones release-assets.ts publishes", () => {
    const targets: InstallTarget[] = [
      { os: "linux", arch: "x64" },
      { os: "darwin", arch: "arm64" },
      { os: "darwin", arch: "x64" },
    ];
    const res = NIX_ASSET_PATTERNS.map((p) => new RegExp(`^${p.replaceAll("<v>", "9\\.8\\.7")}$`));
    for (const [i, t] of targets.entries())
      expect(res[i]?.test(assetNameFor(t, "9.8.7"))).toBe(true);
  });

  test("release-only-diff.ts still imports nothing relative (ci.yml runs a temporary copy)", () => {
    const src = readFileSync(join(import.meta.dir, "release-only-diff.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']\.\.?\//);
    expect(src).not.toMatch(/import\(\s*["']\.\.?\//);
  });
});
