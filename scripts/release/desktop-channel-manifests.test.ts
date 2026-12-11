import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { load as loadYaml } from "js-yaml";

import { publishedName } from "../desktop/desktop-release-assets.ts";
import {
  ARP,
  CASK_MACOS_FLOOR,
  desktopHashes,
  renderCask,
  renderWinget,
  WINGET_ID,
} from "./desktop-channel-manifests.ts";

const V = "12.6.0";
const hex = (s: string) => createHash("sha256").update(s).digest("hex");
const SUMS = [
  `${hex("arm")}  nimbus-desktop-macos-arm64.dmg`,
  `${hex("intel")}  nimbus-desktop-macos-x64.dmg`,
  `${hex("win")}  nimbus-desktop-windows-x64-setup.exe`,
  `${hex("img")}  nimbus-desktop-linux-x86_64.AppImage`,
].join("\n");
const H = desktopHashes(V, SUMS);

describe("desktopHashes", () => {
  test("reads each desktop asset's line", () => {
    expect(H).toEqual({ macArm64: hex("arm"), macX64: hex("intel"), windowsSetup: hex("win") });
  });
  test("a missing or repeated asset is refused", () => {
    expect(() => desktopHashes(V, SUMS.split("\n").slice(1).join("\n"))).toThrow(/arm64\.dmg/);
    expect(() => desktopHashes(V, `${SUMS}\n${hex("x")}  nimbus-desktop-macos-x64.dmg`)).toThrow(
      /exactly once/,
    );
  });
});

describe("the cask", () => {
  const signed = renderCask(V, H, true);
  const unsigned = renderCask(V, H, false);

  test("pins both disk images and names them as the release publishes them", () => {
    expect(signed).toContain(`version "${V}"`);
    expect(signed).toContain(`arm:   "${hex("arm")}"`);
    expect(signed).toContain(`intel: "${hex("intel")}"`);
    for (const [arch, bundle] of [
      ["arm64", `Nimbus_${V}_aarch64.dmg`],
      ["x64", `Nimbus_${V}_x64.dmg`],
    ] as const) {
      expect(`nimbus-desktop-macos-${arch}.dmg`).toBe(publishedName(bundle, V));
    }
    expect(signed).toContain(
      'nimbus-desktop-macos-#{arch}.dmg",\n      verified: "github.com/nimbus-agent/Nimbus/"',
    );
  });

  test("updates itself, refuses over the formula, removes only its own links, never zaps data", () => {
    expect(signed).toContain("auto_updates true");
    expect(signed).toContain('if File.exist?("#{HOMEBREW_PREFIX}/opt/nimbus")');
    expect(signed).toContain("raise Cask::CaskError,");
    expect(signed).toContain('File.readlink(link).include?("/Nimbus.app/Contents/MacOS/")');
    const zap = signed.slice(
      signed.indexOf("zap trash: ["),
      signed.indexOf("]", signed.indexOf("zap trash: [")),
    );
    expect(zap).toContain("Logs/dev.nimbus.desktop");
    expect(zap).not.toContain("Application Support");
  });

  test("the unsigned caveat appears only when the app was not notarized", () => {
    expect(signed).not.toContain("caveats");
    expect(unsigned).toContain("caveats <<~EOS");
    expect(unsigned).toContain("xattr -dr com.apple.quarantine /Applications/Nimbus.app");
  });

  test("the macOS floor is tauri.conf.json's minimumSystemVersion", () => {
    const conf = JSON.parse(
      readFileSync(
        join(import.meta.dir, "..", "..", "packages", "ui", "src-tauri", "tauri.conf.json"),
        "utf8",
      ),
    ) as { bundle: { macOS: { minimumSystemVersion: string } } };
    const symbol: Record<string, string> = {
      "13.0": ":ventura",
      "14.0": ":sonoma",
      "15.0": ":sequoia",
    };
    expect(symbol[conf.bundle.macOS.minimumSystemVersion]).toBe(CASK_MACOS_FLOOR);
  });
});

// A small walker over the vendored winget 1.9.0 JSON schemas: required keys, no unknown keys,
// enum values and array items. (No JSON-schema library is a dependency of this repository.)
type Schema = Record<string, unknown>;
function loadSchema(type: string): Schema {
  const p = join(import.meta.dir, "fixtures", "winget-schema-1.9.0", `manifest.${type}.1.9.0.json`);
  return JSON.parse(readFileSync(p, "utf8").replace(/^﻿/, "")) as Schema;
}
function check(value: unknown, schema: Schema, root: Schema, path: string, errors: string[]): void {
  const ref = schema["$ref"];
  if (typeof ref === "string") {
    const name = ref.replace("#/definitions/", "");
    const def = (root["definitions"] as Record<string, Schema>)[name];
    if (def === undefined) errors.push(`${path}: unknown $ref ${ref}`);
    else check(value, def, root, path, errors);
    return;
  }
  const en = schema["enum"];
  if (Array.isArray(en) && !en.includes(value))
    errors.push(`${path}: ${String(value)} not in enum`);
  const props = schema["properties"] as Record<string, Schema> | undefined;
  if (props !== undefined && typeof value === "object" && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const r of (schema["required"] as string[] | undefined) ?? []) {
      if (!(r in obj)) errors.push(`${path}: missing ${r}`);
    }
    for (const [k, v] of Object.entries(obj)) {
      const sub = props[k];
      if (sub === undefined) errors.push(`${path}: unknown key ${k}`);
      else check(v, sub, root, `${path}.${k}`, errors);
    }
  }
  const items = schema["items"] as Schema | undefined;
  if (items !== undefined && Array.isArray(value)) {
    for (const [i, v] of value.entries()) check(v, items, root, `${path}[${i}]`, errors);
  }
}

describe("the winget manifests", () => {
  const files = renderWinget(V, H);

  test("three files, each valid against the vendored 1.9.0 schema", () => {
    const types: Record<string, string> = {
      [`${WINGET_ID}.yaml`]: "version",
      [`${WINGET_ID}.installer.yaml`]: "installer",
      [`${WINGET_ID}.locale.en-US.yaml`]: "defaultLocale",
    };
    expect(Object.keys(files).sort()).toEqual(Object.keys(types).sort());
    for (const [name, text] of Object.entries(files)) {
      const type = types[name] ?? "";
      expect(
        text.startsWith(
          `# yaml-language-server: $schema=https://aka.ms/winget-manifest.${type}.1.9.0.schema.json\n`,
        ),
      ).toBe(true);
      const schema = loadSchema(type);
      const errors: string[] = [];
      check(loadYaml(text), schema, schema, name, errors);
      expect(errors).toEqual([]);
    }
  });

  test("the per-user NSIS installer, its hash and URL, and Tauri's passive switch", () => {
    const inst = loadYaml(files[`${WINGET_ID}.installer.yaml`] ?? "") as Record<string, unknown>;
    expect(inst["InstallerType"]).toBe("nullsoft");
    expect(inst["Scope"]).toBe("user");
    expect(inst["InstallerSwitches"]).toEqual({ SilentWithProgress: "/P" });
    expect(inst["Installers"]).toEqual([
      {
        Architecture: "x64",
        InstallerUrl: `https://github.com/nimbus-agent/Nimbus/releases/download/v${V}/nimbus-desktop-windows-x64-setup.exe`,
        InstallerSha256: hex("win").toUpperCase(),
      },
    ]);
    const loc = loadYaml(files[`${WINGET_ID}.locale.en-US.yaml`] ?? "") as Record<string, unknown>;
    expect(loc["ManifestType"]).toBe("defaultLocale");
    expect(loc["PublisherUrl"]).toBeDefined();
    expect(loc["PackageUrl"]).toBeDefined();
  });
});

test("the schema walker catches an unknown key, a missing key and a bad enum value", () => {
  const schema = loadSchema("installer");
  const text = renderWinget(V, H)[`${WINGET_ID}.installer.yaml`] ?? "";
  const bad = (loadYaml(text) as Record<string, unknown>) ?? {};
  const errors: string[] = [];
  check(
    { ...bad, Bogus: 1, InstallerType: "nsis", PackageIdentifier: undefined },
    schema,
    schema,
    "x",
    errors,
  );
  const { PackageVersion: _drop, ...missing } = bad;
  check(missing, schema, schema, "y", errors);
  expect(errors.some((e) => e.includes("unknown key Bogus"))).toBe(true);
  expect(errors.some((e) => e.includes("nsis not in enum"))).toBe(true);
  expect(errors.some((e) => e.includes("missing PackageVersion"))).toBe(true);
});

test("the ARP entry follows tauri.conf.json the way Tauri's NSIS template derives it", () => {
  const conf = JSON.parse(
    readFileSync(
      join(import.meta.dir, "..", "..", "packages", "ui", "src-tauri", "tauri.conf.json"),
      "utf8",
    ),
  ) as { productName: string; identifier: string; bundle: { publisher?: string } };
  expect(conf.productName).toBe(ARP.displayName);
  expect(conf.productName).toBe(ARP.productCode);
  expect(conf.bundle.publisher ?? conf.identifier.split(".")[1]).toBe(ARP.publisher);
});
