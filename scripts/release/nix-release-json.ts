#!/usr/bin/env bun
// scripts/release/nix-release-json.ts — `nix/release.json` for one release (Phase 9 slice 7c-2).
//
// The flake (`flake.nix`, `nix/package.nix`) fetches the headless tarball for each system from the
// URL and SRI hash this file holds. It is regenerated per release from the release's GPG-verified
// SHA256SUMS by publish-package-managers.yml's `nix` job, which opens a PR to main with it.
//
// Usage: bun scripts/release/nix-release-json.ts --version <x.y.z> --sha256sums <file> [--out <file>]
//   (without --out, prints the JSON)

import { readFileSync, writeFileSync } from "node:fs";

import { assetNameFor, type InstallTarget } from "../install/lib/release-assets.ts";
import { parseSha256Sums } from "./package-manager-manifests.ts";

export const NIX_REPO = "nimbus-agent/Nimbus";

/** The Nix systems the flake supports, and the published archive each one fetches. */
export const NIX_SYSTEMS: ReadonlyArray<readonly [string, InstallTarget]> = [
  ["x86_64-linux", { os: "linux", arch: "x64" }],
  ["x86_64-darwin", { os: "darwin", arch: "x64" }],
  ["aarch64-darwin", { os: "darwin", arch: "arm64" }],
];

export interface NixRelease {
  readonly version: string;
  readonly assets: Readonly<Record<string, { readonly url: string; readonly hash: string }>>;
}

/** `sha256-<base64>`, the SRI form `fetchurl { hash = … }` takes. */
export function sriFromHex(hex: string): string {
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error(`not a sha256 hex digest: ${hex}`);
  return `sha256-${Buffer.from(hex, "hex").toString("base64")}`;
}

export function nixRelease(version: string, sha256sums: string): NixRelease {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`not a release version: ${version}`);
  const sums = parseSha256Sums(sha256sums);
  const assets: Record<string, { url: string; hash: string }> = {};
  for (const [system, target] of NIX_SYSTEMS) {
    const name = assetNameFor(target, version);
    const hex = sums.get(name);
    if (hex === undefined) throw new Error(`SHA256SUMS has no line for ${name}`);
    assets[system] = {
      url: `https://github.com/${NIX_REPO}/releases/download/v${version}/${name}`,
      hash: sriFromHex(hex),
    };
  }
  return { version, assets };
}

/** Stable, two-space, one key per line: the shape `release-only-diff.ts` judges a bump of. */
export function renderNixRelease(release: NixRelease): string {
  return `${JSON.stringify(release, null, 2)}\n`;
}

function arg(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const version = arg(argv, "--version");
  const sumsPath = arg(argv, "--sha256sums");
  const out = arg(argv, "--out");
  if (version === undefined || sumsPath === undefined) {
    console.error(
      "usage: nix-release-json.ts --version <x.y.z> --sha256sums <file> [--out <file>]",
    );
    process.exit(2);
  }
  try {
    const text = renderNixRelease(nixRelease(version, readFileSync(sumsPath, "utf8")));
    if (out === undefined) process.stdout.write(text);
    else writeFileSync(out, text);
  } catch (err) {
    console.error(`nix-release-json: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
