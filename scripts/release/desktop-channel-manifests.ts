#!/usr/bin/env bun
// scripts/release/desktop-channel-manifests.ts — the desktop app's Homebrew cask and winget
// manifests for one release (Phase 9 slice 7c-1). publish-desktop-channels.yml runs it after
// release-desktop.yml published the desktop assets, from their GPG-verified SHA256SUMS-desktop.
//
// Usage: bun scripts/release/desktop-channel-manifests.ts --version <x.y.z> \
//          --sha256sums <SHA256SUMS-desktop> --notarized yes|no --out-dir <dir>
// Writes <dir>/nimbus-desktop.rb and <dir>/winget/NimbusAgent.NimbusDesktop/<version>/*.yaml.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { publishedName } from "../desktop/desktop-release-assets.ts";
import { parseSha256Sums } from "./package-manager-manifests.ts";

export const REPO = "nimbus-agent/Nimbus";
export const WINGET_ID = "NimbusAgent.NimbusDesktop";
export const WINGET_MANIFEST_VERSION = "1.9.0";
/** `bundle.macOS.minimumSystemVersion` in tauri.conf.json, as Homebrew's macOS symbol. */
export const CASK_MACOS_FLOOR = ":ventura";
/**
 * The Add/Remove Programs entry Tauri's NSIS template writes (`installer.nsi`): the key and
 * DisplayName are `${PRODUCTNAME}` (tauri.conf.json `productName`, version-independent), and
 * Publisher is `${MANUFACTURER}`, which is `bundle.publisher` or, with none set (ours), the second
 * segment of the identifier `dev.nimbus.desktop`. Pinned by a test against tauri.conf.json.
 */
export const ARP = { productCode: "Nimbus", displayName: "Nimbus", publisher: "nimbus" } as const;

export interface DesktopHashes {
  readonly macArm64: string;
  readonly macX64: string;
  readonly windowsSetup: string;
}

/** Exactly one line per asset: a missing or repeated name is refused, never guessed. */
export function desktopHashes(version: string, sha256sums: string): DesktopHashes {
  const lines = sha256sums.split("\n").filter((l) => l.trim() !== "");
  const pick = (file: string): string => {
    const name = publishedName(file, version);
    const count = lines.filter(
      (l) => l.trim().endsWith(` ${name}`) || l.trim().endsWith(`*${name}`),
    ).length;
    const hex = parseSha256Sums(sha256sums).get(name);
    if (count !== 1 || hex === undefined) {
      throw new Error(`SHA256SUMS-desktop must list ${name} exactly once (found ${count})`);
    }
    return hex;
  };
  return {
    macArm64: pick(`Nimbus_${version}_aarch64.dmg`),
    macX64: pick(`Nimbus_${version}_x64.dmg`),
    windowsSetup: pick(`Nimbus_${version}_x64-setup.exe`),
  };
}

const UNSIGNED_CAVEAT = `    This build of the Nimbus app is not signed by Apple, so macOS blocks its first launch.
    Open it once from Finder with Control-click > Open, or clear the quarantine flag:
      xattr -dr com.apple.quarantine /Applications/Nimbus.app
    Details: https://nimbus-agent.dev/user-guide/install/#desktop-app-experimental`;

export function renderCask(version: string, h: DesktopHashes, notarized: boolean): string {
  const caveats = notarized ? "" : `\n  caveats <<~EOS\n${UNSIGNED_CAVEAT}\n  EOS\n`;
  return `cask "nimbus-desktop" do
  arch arm: "arm64", intel: "x64"

  version "${version}"
  sha256 arm:   "${h.macArm64}",
         intel: "${h.macX64}"

  url "https://github.com/${REPO}/releases/download/v#{version}/nimbus-desktop-macos-#{arch}.dmg",
      verified: "github.com/${REPO}/"
  name "Nimbus"
  desc "Local-first AI agent: desktop app with the Nimbus gateway and CLI"
  homepage "https://nimbus-agent.dev/"

  # The app updates itself in /Applications; \`brew upgrade --greedy\` also moves it.
  auto_updates true
  depends_on macos: ">= ${CASK_MACOS_FLOOR}"

  # The app includes the CLI. Homebrew documents \`conflicts_with formula:\` as not working.
  preflight do
    if File.exist?("#{HOMEBREW_PREFIX}/opt/nimbus")
      raise ::Cask::CaskError,
            "The nimbus formula is installed. Run \`brew uninstall nimbus\` first: the app includes the nimbus CLI."
    end
  end

  app "Nimbus.app"

  uninstall quit: "dev.nimbus.desktop"

  # The app links ~/.local/bin/nimbus and nimbus-gateway into itself on first launch. Remove a
  # link only when it points into a Nimbus.app; leave anything else alone.
  uninstall_postflight do
    ["nimbus", "nimbus-gateway"].each do |name|
      link = File.expand_path("~/.local/bin/#{name}")
      next unless File.symlink?(link)
      next unless File.readlink(link).include?("/Nimbus.app/Contents/MacOS/")

      File.delete(link)
    end
  end

  # Never the data directory (~/Library/Application Support/Nimbus).
  zap trash: [
    "~/Library/Caches/dev.nimbus.desktop",
    "~/Library/Logs/dev.nimbus.desktop",
  ]
${caveats}end
`;
}

const schema = (type: string) =>
  `# yaml-language-server: $schema=https://aka.ms/winget-manifest.${type}.${WINGET_MANIFEST_VERSION}.schema.json\n`;

export function renderWinget(version: string, h: DesktopHashes): Record<string, string> {
  const url = `https://github.com/${REPO}/releases/download/v${version}/${publishedName(`Nimbus_${version}_x64-setup.exe`, version)}`;
  const head = `PackageIdentifier: ${WINGET_ID}\nPackageVersion: ${version}\n`;
  return {
    [`${WINGET_ID}.yaml`]: `${schema("version")}${head}DefaultLocale: en-US\nManifestType: version\nManifestVersion: ${WINGET_MANIFEST_VERSION}\n`,
    [`${WINGET_ID}.installer.yaml`]: `${schema("installer")}${head}InstallerType: nullsoft
Scope: user
InstallModes:
  - interactive
  - silent
  - silentWithProgress
InstallerSwitches:
  SilentWithProgress: /P
UpgradeBehavior: install
Commands:
  - nimbus
AppsAndFeaturesEntries:
  - DisplayName: ${ARP.displayName}
    Publisher: ${ARP.publisher}
    ProductCode: ${ARP.productCode}
Installers:
  - Architecture: x64
    InstallerUrl: ${url}
    InstallerSha256: ${h.windowsSetup.toUpperCase()}
ManifestType: installer
ManifestVersion: ${WINGET_MANIFEST_VERSION}
`,
    [`${WINGET_ID}.locale.en-US.yaml`]: `${schema("defaultLocale")}${head}PackageLocale: en-US
Publisher: Nimbus
PublisherUrl: https://github.com/nimbus-agent
PublisherSupportUrl: https://github.com/${REPO}/issues
PackageName: Nimbus Desktop
PackageUrl: https://github.com/${REPO}
License: AGPL-3.0-only
LicenseUrl: https://github.com/${REPO}/blob/main/LICENSE
ShortDescription: Local-first AI agent framework, with its desktop app, gateway and CLI.
Description: Nimbus keeps a private local index of your work tools and runs agent workflows on your machine. The desktop app bundles the gateway and the nimbus CLI and updates itself.
Tags:
  - ai-agent
  - local-first
  - mcp
ReleaseNotesUrl: https://github.com/${REPO}/releases/tag/v${version}
ManifestType: defaultLocale
ManifestVersion: ${WINGET_MANIFEST_VERSION}
`,
  };
}

function arg(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
}

export function main(argv: readonly string[]): number {
  const version = arg(argv, "--version");
  const sums = arg(argv, "--sha256sums");
  const notarized = arg(argv, "--notarized");
  const out = arg(argv, "--out-dir");
  if (
    version === undefined ||
    !/^\d+\.\d+\.\d+$/.test(version) ||
    sums === undefined ||
    (notarized !== "yes" && notarized !== "no") ||
    out === undefined
  ) {
    console.error(
      "usage: desktop-channel-manifests.ts --version <x.y.z> --sha256sums <file> --notarized yes|no --out-dir <dir>",
    );
    return 2;
  }
  try {
    const h = desktopHashes(version, readFileSync(sums, "utf8"));
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "nimbus-desktop.rb"), renderCask(version, h, notarized === "yes"));
    const dir = join(out, "winget", WINGET_ID, version);
    mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(renderWinget(version, h))) {
      writeFileSync(join(dir, name), text);
    }
    return 0;
  } catch (err) {
    console.error(`desktop-channel-manifests: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
