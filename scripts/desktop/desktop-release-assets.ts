/**
 * Phase 9 slice 4b-1: the desktop app's files as they are published on a `vX.Y.Z` release, and the
 * updater manifest (`desktop-latest.json`) that points at them.
 *
 * Tauri names its bundles `Nimbus_<v>_…`, which beside the headless aliases already on every release
 * (`Nimbus-x86_64.AppImage`, `nimbus_amd64.deb`) would differ from them only in case and version. They
 * are published under a `nimbus-desktop` prefix instead, in the headless assets' scheme: installers
 * unversioned (a stable `releases/latest/download/<name>` link), packages versioned. Renaming touches
 * neither signature: minisign signs the bytes and the trusted comment, GPG the bytes.
 *
 *   stage    --in <dir> --out <dir> --version <x.y.z> [--require-asc] [--no-updater]
 *   manifest --dir <staged dir> --version <x.y.z> --out <file> [--conf <tauri.conf.json>]
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import {
  checkSignature,
  parsePublicKey,
  parseSignature,
  pubkeyFromConf,
} from "./verify-updater-signature.ts";

const STABLE_VERSION = /^\d+\.\d+\.\d+$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** One published file: the Tauri bundle name it comes from, and what each signature it carries is. */
interface AssetRule {
  readonly bundle: (v: string) => string;
  readonly published: (v: string) => string;
  /** Carries a minisign `.sig` (an updater artifact). */
  readonly updater: boolean;
  /** Carries a GPG `.asc` (the Linux outputs). */
  readonly gpg: boolean;
}

const RULES: readonly AssetRule[] = [
  {
    bundle: (v) => `Nimbus_${v}_amd64.AppImage`,
    published: () => "nimbus-desktop-linux-x86_64.AppImage",
    updater: true,
    gpg: true,
  },
  {
    bundle: (v) => `Nimbus_${v}_amd64.deb`,
    published: (v) => `nimbus-desktop_${v}_amd64.deb`,
    updater: false,
    gpg: true,
  },
  {
    bundle: (v) => `Nimbus-${v}-1.x86_64.rpm`,
    published: (v) => `nimbus-desktop-${v}-x86_64.rpm`,
    updater: false,
    gpg: true,
  },
  {
    bundle: (v) => `Nimbus_${v}_x64-setup.exe`,
    published: () => "nimbus-desktop-windows-x64-setup.exe",
    updater: true,
    gpg: false,
  },
  {
    bundle: (v) => `Nimbus_${v}_aarch64.dmg`,
    published: () => "nimbus-desktop-macos-arm64.dmg",
    updater: false,
    gpg: false,
  },
  {
    bundle: (v) => `Nimbus_${v}_x64.dmg`,
    published: () => "nimbus-desktop-macos-x64.dmg",
    updater: false,
    gpg: false,
  },
  {
    bundle: (v) => `Nimbus_${v}_aarch64.app.tar.gz`,
    published: () => "nimbus-desktop-macos-arm64.app.tar.gz",
    updater: true,
    gpg: false,
  },
  {
    bundle: (v) => `Nimbus_${v}_x64.app.tar.gz`,
    published: () => "nimbus-desktop-macos-x64.app.tar.gz",
    updater: true,
    gpg: false,
  },
];

/** The updater's platform keys, each with the published file it installs. */
export const UPDATER_PLATFORMS: Readonly<Record<string, string>> = {
  "linux-x86_64": "nimbus-desktop-linux-x86_64.AppImage",
  "windows-x86_64": "nimbus-desktop-windows-x64-setup.exe",
  "darwin-x86_64": "nimbus-desktop-macos-x64.app.tar.gz",
  "darwin-aarch64": "nimbus-desktop-macos-arm64.app.tar.gz",
};

/**
 * The unversioned names a `releases/latest/download/<name>` link may cite (the docs check reads
 * this), with their signatures and the checksum file.
 */
export function latestDownloadNames(): string[] {
  const names = ["SHA256SUMS-desktop", "SHA256SUMS-desktop.asc", "desktop-latest.json"];
  for (const r of RULES) {
    const name = r.published("0.0.0");
    if (name.includes("0.0.0")) continue;
    names.push(name);
    if (r.updater) names.push(`${name}.sig`);
    if (r.gpg) names.push(`${name}.asc`);
  }
  return names.sort();
}

function requireStable(version: string): void {
  if (!STABLE_VERSION.test(version)) {
    throw new Error(`not a release version (x.y.z): ${version}`);
  }
}

/**
 * The published name of one bundle file (`.sig` and `.asc` follow their file), or a thrown error for
 * anything that is not one of this version's bundles.
 */
export function publishedName(file: string, version: string): string {
  requireStable(version);
  for (const suffix of ["", ".sig", ".asc"]) {
    if (suffix !== "" && !file.endsWith(suffix)) continue;
    const base = suffix === "" ? file : file.slice(0, -suffix.length);
    const rule = RULES.find((r) => r.bundle(version) === base);
    if (rule === undefined) continue;
    if (suffix === ".sig" && !rule.updater) break;
    if (suffix === ".asc" && !rule.gpg) break;
    return rule.published(version) + suffix;
  }
  throw new Error(`not a desktop bundle file of version ${version}: ${file}`);
}

/** Every file a complete publish must have. */
export function expectedPublished(
  version: string,
  opts: { requireAsc: boolean; updater: boolean },
): string[] {
  requireStable(version);
  const names: string[] = [];
  for (const r of RULES) {
    const isTarball = r.bundle(version).endsWith(".app.tar.gz");
    if (isTarball && !opts.updater) continue;
    const name = r.published(version);
    names.push(name);
    if (r.updater && opts.updater) names.push(`${name}.sig`);
    if (r.gpg && opts.requireAsc) names.push(`${name}.asc`);
  }
  return names.sort();
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

export interface StageInput {
  readonly inDir: string;
  readonly outDir: string;
  readonly version: string;
  readonly requireAsc: boolean;
  /** False for a tag cut before slice 4a: its app has no updater, so no tarball and no `.sig`. */
  readonly updater: boolean;
}

/**
 * Copy every bundle file under `inDir` (the four downloaded artifacts, any depth) to `outDir` under
 * its published name. Refuses an unknown file, a duplicate, and a set that is not exactly complete:
 * a partial set must never be published (owner decision 9).
 */
export function stageDesktopAssets(input: StageInput): string[] {
  const expected = expectedPublished(input.version, input);
  const seen = new Map<string, string>();
  for (const file of walk(input.inDir)) {
    const name = publishedName(basename(file), input.version);
    const earlier = seen.get(name);
    if (earlier !== undefined) throw new Error(`two files publish as ${name}: ${earlier}, ${file}`);
    seen.set(name, file);
  }
  const missing = expected.filter((n) => !seen.has(n));
  const extra = [...seen.keys()].filter((n) => !expected.includes(n));
  if (missing.length > 0) throw new Error(`incomplete desktop set, missing: ${missing.join(", ")}`);
  if (extra.length > 0) throw new Error(`unexpected desktop files: ${extra.join(", ")}`);
  mkdirSync(input.outDir, { recursive: true });
  for (const [name, file] of seen) copyFileSync(file, join(input.outDir, name));
  return expected;
}

export interface ManifestInput {
  readonly version: string;
  readonly pubDate: string;
  readonly repository: string;
  /** Platform key -> the `.sig` file's text, as `tauri signer sign` wrote it. */
  readonly signatures: Readonly<Record<string, string>>;
}

export interface UpdaterManifest {
  readonly version: string;
  readonly notes: string;
  readonly pub_date: string;
  readonly platforms: Record<string, { readonly signature: string; readonly url: string }>;
}

/** Tauri's static update manifest. Every platform must be present: a partial manifest is refused. */
export function buildDesktopManifest(input: ManifestInput): UpdaterManifest {
  requireStable(input.version);
  if (!/^[\w.-]+\/[\w.-]+$/.test(input.repository)) {
    throw new Error(`not an owner/repo: ${input.repository}`);
  }
  // The plugin parses pub_date as RFC 3339 and fails the whole check on anything else.
  if (!RFC3339.test(input.pubDate) || Number.isNaN(Date.parse(input.pubDate))) {
    throw new Error(`not an RFC 3339 date: ${input.pubDate}`);
  }
  const tag = `v${input.version}`;
  const base = `https://github.com/${input.repository}/releases/download/${tag}`;
  const platforms: Record<string, { signature: string; url: string }> = {};
  for (const [key, file] of Object.entries(UPDATER_PLATFORMS)) {
    const signature = input.signatures[key]?.trim() ?? "";
    if (signature.length === 0) throw new Error(`no signature for ${key}`);
    platforms[key] = { signature, url: `${base}/${file}` };
  }
  return {
    version: input.version,
    notes: `https://github.com/${input.repository}/releases/tag/${tag}`,
    pub_date: input.pubDate,
    platforms,
  };
}

/**
 * Read each updater file's `.sig` from a staged directory, verify it against the key the app pins
 * and the version (so a stale or foreign signature never reaches the manifest), and return the
 * signatures by platform.
 */
export function verifiedSignatures(
  dir: string,
  version: string,
  pubkeyB64: string,
): Record<string, string> {
  const pub = parsePublicKey(pubkeyB64);
  const out: Record<string, string> = {};
  for (const [key, file] of Object.entries(UPDATER_PLATFORMS)) {
    const path = join(dir, file);
    if (!existsSync(`${path}.sig`)) throw new Error(`no signature file for ${file}`);
    const sigText = readFileSync(`${path}.sig`, "utf8");
    const reason = checkSignature(pub, parseSignature(sigText), readFileSync(path), version);
    if (reason !== null) throw new Error(`${file}: ${reason}`);
    out[key] = sigText;
  }
  return out;
}

function arg(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

function required(argv: readonly string[], name: string): string {
  const v = arg(argv, name);
  if (v === undefined) throw new Error(`missing ${name}`);
  return v;
}

export function main(argv: readonly string[], env: Record<string, string | undefined>): number {
  try {
    const [mode, ...rest] = argv;
    const version = required(rest, "--version");
    if (mode === "stage") {
      const staged = stageDesktopAssets({
        inDir: required(rest, "--in"),
        outDir: required(rest, "--out"),
        version,
        requireAsc: rest.includes("--require-asc"),
        updater: !rest.includes("--no-updater"),
      });
      for (const name of staged) console.log(name);
      return 0;
    }
    if (mode === "manifest") {
      const conf = arg(rest, "--conf") ?? join("packages", "ui", "src-tauri", "tauri.conf.json");
      const repository = env["GITHUB_REPOSITORY"] ?? "nimbus-agent/Nimbus";
      const manifest = buildDesktopManifest({
        version,
        pubDate: new Date().toISOString(),
        repository,
        signatures: verifiedSignatures(
          required(rest, "--dir"),
          version,
          pubkeyFromConf(readFileSync(conf, "utf8")),
        ),
      });
      writeFileSync(required(rest, "--out"), `${JSON.stringify(manifest, null, 2)}\n`);
      console.log(
        `desktop-latest.json: ${version}, ${Object.keys(manifest.platforms).length} platforms`,
      );
      return 0;
    }
    console.error("usage: desktop-release-assets.ts stage|manifest --version <x.y.z> …");
    return 2;
  } catch (e) {
    console.error(`::error::${(e as Error).message}`);
    return 1;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2), process.env));
