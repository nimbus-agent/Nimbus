#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildAppImage } from "./package-linux-installers/appimage.ts";
import { buildDeb } from "./package-linux-installers/deb.ts";
import { buildRpm } from "./package-linux-installers/rpm.ts";
import { resolveSandboxHelper } from "./package-linux-installers/sandbox-helper.ts";
import type { Build } from "./package-linux-installers/staging.ts";
import { buildTarball } from "./package-linux-installers/tarball.ts";

const repoRoot = resolve(import.meta.dir, "..");

const MAKE_BIN = "/usr/bin/make";

function parseArg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  if (i >= 0 && process.argv[i + 1] !== undefined) {
    return process.argv[i + 1];
  }
  return undefined;
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function printUsage(): void {
  console.log(`Usage: bun scripts/package-linux-installers.ts [options]

Builds Linux release artifacts from a headless bundle directory:
  - nimbus-headless-linux-amd64-v<ver>.tar.gz
  - nimbus-headless_<ver>_amd64.deb
  - nimbus-headless-<ver>-x86_64.AppImage
  - nimbus-headless-<ver>-x86_64.rpm           (with --rpm)

Options:
  --bundle <dir>          Input: directory containing nimbus + nimbus-gateway
                          (default: dist/headless-bundle — emitted by
                          scripts/package-headless-bundle.ts)
  --out <dir>             Output directory (default: dist/installers; wiped
                          clean before writing)
  --version <ver>         Version string used in artifact names. Leading 'v'
                          stripped. (default: $NIMBUS_RELEASE_VERSION or 0.0.0)
  --appimagetool <path>   Path to an appimagetool binary. If omitted, falls
                          back to /usr/local/bin/appimagetool. Required when
                          --skip-appimage is not set.
  --skip-appimage         Produce only .deb + tarball. Useful for tests and
                          offline builds.
  --sandbox-helper <path> Use a pre-built nimbus-sandbox-helper binary instead
                          of compiling from packages/gateway/src-native/. Tests
                          pass a stub via this flag.
  --make <path>           Path to make (default: /usr/bin/make).
  --rpm                   Also build an .rpm via rpmbuild.
  --rpmbuild <path>       Path to the rpmbuild binary (default: rpmbuild on PATH).
  --help, -h              Show this message.

Prerequisites: /usr/bin/tar, /usr/bin/dpkg-deb, and (unless --skip-appimage)
an appimagetool binary. libfuse2 is required at runtime of appimagetool — on
Ubuntu 22.04 install via 'sudo apt install libfuse2'; on Ubuntu 24.04+ install
libfuse2t64 or pass --skip-appimage and build AppImage elsewhere.

Every package ships the sandbox helper, so a build with no helper fails. Unless
--sandbox-helper is passed, or the bundle carries one, the script runs
'make -C packages/gateway/src-native/sandbox-helper', which requires a C99
compiler and a static libc (libc6-dev on Debian and Ubuntu).
`);
}

if (hasFlag("--help") || hasFlag("-h")) {
  printUsage();
  process.exit(0);
}

const bundleDir = resolve(repoRoot, parseArg("--bundle") ?? join("dist", "headless-bundle"));
const version = (parseArg("--version") ?? process.env["NIMBUS_RELEASE_VERSION"] ?? "0.0.0").replace(
  /^v/,
  "",
);
const outRoot = resolve(repoRoot, parseArg("--out") ?? join("dist", "installers"));
const skipAppImage = hasFlag("--skip-appimage");
const appImageToolOverride = parseArg("--appimagetool");
const sandboxHelperOverride = parseArg("--sandbox-helper");
const makeBin = parseArg("--make") ?? MAKE_BIN;
const buildRpmFlag = hasFlag("--rpm");
const rpmbuildOverride = parseArg("--rpmbuild");

const gw = join(bundleDir, "nimbus-gateway");
const cli = join(bundleDir, "nimbus");

for (const [label, p] of [
  ["gateway", gw],
  ["cli", cli],
] as const) {
  if (!existsSync(p)) {
    console.error(
      `package-linux-installers: missing ${label} at ${p}\n` +
        `Run: (cd packages/gateway && bun build src/index.ts --compile --outfile ../../dist/nimbus-gateway --target bun)\n` +
        `      (cd packages/cli && bun build src/index.ts --compile --outfile ../../dist/nimbus --target bun)\n` +
        `      bun run package:headless`,
    );
    process.exit(1);
  }
}

if (existsSync(outRoot)) {
  rmSync(outRoot, { recursive: true, force: true });
}
mkdirSync(outRoot, { recursive: true });

const build: Build = {
  repoRoot,
  outRoot,
  version,
  gw,
  cli,
  vec0: join(bundleDir, "vec0.so"),
  sandboxHelper: resolveSandboxHelper({
    repoRoot,
    bundleDir,
    override: sandboxHelperOverride,
    makeBin,
  }),
};

const tgzPath = buildTarball(build, `nimbus-headless-linux-amd64-v${version}.tar.gz`);
const debPath = buildDeb(build);
console.log(`Linux installers written to ${outRoot}`);
console.log(`  ${tgzPath}`);
console.log(`  ${debPath}`);

if (buildRpmFlag) {
  const rpmbuildBin = rpmbuildOverride ?? "rpmbuild";
  if (
    !rpmbuildOverride &&
    spawnSync(rpmbuildBin, ["--version"], { stdio: "ignore" }).status !== 0
  ) {
    console.error(
      "package-linux-installers: --rpm requested but `rpmbuild` not found on PATH.\n" +
        "  Pass --rpmbuild <path>, or install it (sudo apt-get install rpm).",
    );
    process.exit(1);
  }
  const rpmPath = buildRpm(build, rpmbuildBin);
  console.log(`  ${rpmPath}`);
}

if (!skipAppImage) {
  const toolPath = appImageToolOverride ?? "/usr/local/bin/appimagetool";
  if (!appImageToolOverride && !existsSync(toolPath)) {
    console.error(
      `package-linux-installers: appimagetool not found at ${toolPath}.\n` +
        `Pass --appimagetool <path> or --skip-appimage.\n` +
        `Download: https://appimage.github.io/appimagetool/`,
    );
    process.exit(1);
  }
  const appImagePath = buildAppImage(build, toolPath);
  console.log(`  ${appImagePath}`);

  const installSrcDir = join(repoRoot, "scripts", "install", "unix");
  const appImageInstall = join(outRoot, "install.sh");
  const appImageUninstall = join(outRoot, "uninstall.sh");
  copyFileSync(join(installSrcDir, "install.sh"), appImageInstall);
  copyFileSync(join(installSrcDir, "uninstall.sh"), appImageUninstall);
  chmodSync(appImageInstall, 0o755);
  chmodSync(appImageUninstall, 0o755);
  console.log(`  ${appImageInstall}`);
  console.log(`  ${appImageUninstall}`);
}
