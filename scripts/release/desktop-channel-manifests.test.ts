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
    expect(signed).toContain("raise ::Cask::CaskError,");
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

// A small validator over the vendored winget 1.9.0 JSON schemas (no JSON-schema library is a
// dependency of this repository). It covers every keyword those three schemas use on the values
// we emit: $ref, type, const, enum, pattern, min/maxLength, min/maxItems, uniqueItems,
// minimum/maximum, required, properties (no unknown keys), items, oneOf and not. `format` and the
// annotation keywords (title, description, default) constrain nothing here.
type Schema = Record<string, unknown>;
function loadSchema(type: string): Schema {
  const p = join(import.meta.dir, "fixtures", "winget-schema-1.9.0", `manifest.${type}.1.9.0.json`);
  return JSON.parse(readFileSync(p, "utf8").replace(/^\uFEFF/, "")) as Schema;
}
function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}
function typeMatches(value: unknown, declared: unknown): boolean {
  const want = Array.isArray(declared) ? declared : [declared];
  const got = typeOf(value);
  return want.includes(got) || (got === "integer" && want.includes("number"));
}
function checkScalar(value: unknown, schema: Schema, path: string, errors: string[]): void {
  if ("const" in schema && value !== schema["const"])
    errors.push(`${path}: not ${String(schema["const"])}`);
  const en = schema["enum"];
  if (Array.isArray(en) && !en.includes(value))
    errors.push(`${path}: ${String(value)} not in enum`);
  if (typeof value === "string") {
    const pattern = schema["pattern"];
    if (typeof pattern === "string" && !new RegExp(pattern).test(value)) {
      errors.push(`${path}: ${value} does not match ${pattern}`);
    }
    const min = schema["minLength"];
    const max = schema["maxLength"];
    if (typeof min === "number" && value.length < min) errors.push(`${path}: shorter than ${min}`);
    if (typeof max === "number" && value.length > max) errors.push(`${path}: longer than ${max}`);
  }
  if (typeof value === "number") {
    const min = schema["minimum"];
    const max = schema["maximum"];
    if (typeof min === "number" && value < min) errors.push(`${path}: below ${min}`);
    if (typeof max === "number" && value > max) errors.push(`${path}: above ${max}`);
  }
}
function checkArray(
  value: unknown[],
  schema: Schema,
  root: Schema,
  path: string,
  errors: string[],
): void {
  const min = schema["minItems"];
  const max = schema["maxItems"];
  if (typeof min === "number" && value.length < min)
    errors.push(`${path}: fewer than ${min} items`);
  if (typeof max === "number" && value.length > max) errors.push(`${path}: more than ${max} items`);
  if (
    schema["uniqueItems"] === true &&
    new Set(value.map((v) => JSON.stringify(v))).size !== value.length
  ) {
    errors.push(`${path}: repeated items`);
  }
  const items = schema["items"] as Schema | undefined;
  if (items !== undefined) {
    for (const [i, v] of value.entries()) check(v, items, root, `${path}[${i}]`, errors);
  }
}
function checkObject(
  obj: Record<string, unknown>,
  schema: Schema,
  root: Schema,
  path: string,
  errors: string[],
): void {
  for (const r of (schema["required"] as string[] | undefined) ?? []) {
    if (obj[r] === undefined) errors.push(`${path}: missing ${r}`);
  }
  const props = schema["properties"] as Record<string, Schema> | undefined;
  if (props === undefined) return;
  for (const [k, v] of Object.entries(obj)) {
    const sub = props[k];
    if (sub === undefined) errors.push(`${path}: unknown key ${k}`);
    else check(v, sub, root, `${path}.${k}`, errors);
  }
}
function check(value: unknown, schema: Schema, root: Schema, path: string, errors: string[]): void {
  const ref = schema["$ref"];
  if (typeof ref === "string") {
    const def = (root["definitions"] as Record<string, Schema>)[ref.replace("#/definitions/", "")];
    if (def === undefined) errors.push(`${path}: unknown $ref ${ref}`);
    else check(value, def, root, path, errors);
    return;
  }
  if (value === undefined) {
    errors.push(`${path}: undefined`);
    return;
  }
  if ("type" in schema && !typeMatches(value, schema["type"])) {
    errors.push(`${path}: a ${typeOf(value)}, not ${JSON.stringify(schema["type"])}`);
    return;
  }
  checkScalar(value, schema, path, errors);
  if (Array.isArray(value)) checkArray(value, schema, root, path, errors);
  else if (typeof value === "object" && value !== null) {
    checkObject(value as Record<string, unknown>, schema, root, path, errors);
  }
  const oneOf = schema["oneOf"];
  if (Array.isArray(oneOf)) {
    const passing = (oneOf as Schema[]).filter((s) => {
      const e: string[] = [];
      check(value, s, root, path, e);
      return e.length === 0;
    }).length;
    if (passing !== 1) errors.push(`${path}: matches ${passing} of oneOf, not exactly 1`);
  }
  const not = schema["not"] as Schema | undefined;
  if (not !== undefined) {
    const e: string[] = [];
    check(value, not, root, path, e);
    if (e.length === 0) errors.push(`${path}: matches a schema it must not`);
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
      const schema = loadSchema(type);
      // winget (1.7+ manifests) reads the type from the schema comment, case-sensitively, and
      // rejects `defaultlocale`: the header must spell the type as ManifestType does. The schema's
      // own $id is lowercase upstream, so it matches only case-insensitively.
      const header = text.split("\n")[0] ?? "";
      expect(header).toBe(
        `# yaml-language-server: $schema=https://aka.ms/winget-manifest.${type}.1.9.0.schema.json`,
      );
      expect((loadYaml(text) as Record<string, unknown>)["ManifestType"]).toBe(type);
      expect(header.toLowerCase()).toBe(
        `# yaml-language-server: $schema=${String(schema["$id"])}`.toLowerCase(),
      );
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

test("the schema check catches each kind of error it claims to", () => {
  const schema = loadSchema("installer");
  const good = loadYaml(renderWinget(V, H)[`${WINGET_ID}.installer.yaml`] ?? "") as Record<
    string,
    unknown
  >;
  const errorsFor = (manifest: Record<string, unknown>): string[] => {
    const errors: string[] = [];
    check(manifest, schema, schema, "m", errors);
    return errors;
  };
  expect(errorsFor(good)).toEqual([]);
  const installer = (good["Installers"] as Record<string, unknown>[])[0] ?? {};
  const cases: [string, Record<string, unknown>, string][] = [
    ["unknown key", { ...good, Bogus: 1 }, "unknown key Bogus"],
    ["bad enum", { ...good, InstallerType: "nsis" }, "nsis not in enum"],
    ["undefined required", { ...good, PackageIdentifier: undefined }, "missing PackageIdentifier"],
    ["wrong const", { ...good, ManifestType: "defaultLocale" }, "ManifestType: not installer"],
    ["empty list", { ...good, Installers: [] }, "fewer than 1 items"],
    ["wrong type", { ...good, PackageVersion: 12 }, "PackageVersion: a integer"],
    [
      "bad pattern",
      { ...good, Installers: [{ ...installer, InstallerSha256: "XYZ" }] },
      "does not match",
    ],
    ["repeated item", { ...good, InstallModes: ["silent", "silent"] }, "repeated items"],
  ];
  for (const [what, manifest, needle] of cases) {
    const errors = errorsFor(manifest);
    expect(`${what}: ${errors.some((e) => e.includes(needle))}`).toBe(`${what}: true`);
  }
  const { PackageVersion: _drop, ...missing } = good;
  expect(errorsFor(missing).some((e) => e.includes("missing PackageVersion"))).toBe(true);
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

test("the vendored schemas are byte-for-byte the files SOURCES.md records", () => {
  const dir = join(import.meta.dir, "fixtures", "winget-schema-1.9.0");
  const sources = readFileSync(join(dir, "SOURCES.md"), "utf8");
  for (const type of ["version", "installer", "defaultLocale"]) {
    const file = `manifest.${type}.1.9.0.json`;
    const sha = createHash("sha256")
      .update(readFileSync(join(dir, file)))
      .digest("hex");
    expect(sources).toContain(`| \`${file}\` | \`${sha}\` |`);
  }
});
