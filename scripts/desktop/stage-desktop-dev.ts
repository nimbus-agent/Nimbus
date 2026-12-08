import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { type CliIo, exeExt, REPO_ROOT } from "./stage-desktop-sidecars.ts";

/**
 * The host side of `stage-desktop-sidecars.ts`: the real triple, and `--dev`, which builds what a
 * release build downloads as artifacts.
 *
 * `--dev` runs the same commands as `release.yml`'s `build-gateway` / `build-cli` jobs (without
 * the Windows PE stamping or the release-commit embed): the admin console first (the gateway
 * embeds it with `{ type: "file" }` imports), both `bun build --compile`s, on macOS the ad hoc
 * re-sign of both (as release.yml's "Ad hoc re-sign (macOS)" step), the sqlite-vec sidecar,
 * on macOS the bundled SQLite (`$NIMBUS_SQLITE_PATH` when `setup-nimbus-ci` already built it, else
 * `scripts/build-sqlite-darwin.ts`), and the host's sandbox helper (none on macOS).
 */

export const DEV_BUILD_DIR = join(REPO_ROOT, "dist", "desktop-dev");

function run(cmd: string[], cwd: string = REPO_ROOT): void {
  process.stdout.write(`stage-desktop-sidecars: $ ${cmd.join(" ")}\n`);
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if (proc.exitCode !== 0) {
    throw new Error(`\`${cmd.join(" ")}\` failed with exit code ${String(proc.exitCode)}`);
  }
}

export function rustHostTriple(): string {
  const proc = Bun.spawnSync(["rustc", "--print", "host-tuple"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const triple = proc.stdout.toString().trim();
  if (proc.exitCode !== 0 || triple === "") {
    throw new Error(
      `\`rustc --print host-tuple\` failed (${proc.stderr.toString().trim()}); install the Rust ` +
        "toolchain or pass --target-triple",
    );
  }
  return triple;
}

function compile(pkg: "gateway" | "cli", outfile: string): void {
  run(
    [
      process.execPath,
      "build",
      "src/index.ts",
      "--compile",
      "--outfile",
      outfile,
      "--target",
      "bun",
    ],
    join(REPO_ROOT, "packages", pkg),
  );
}

/**
 * The ad hoc re-sign `release.yml` runs after each macOS compile. `bun build --compile` keeps
 * bun's own signature, which is invalid once the payload is embedded, and a binary so signed is
 * refused its own keychain items in a later process.
 */
export function adhocSignCommand(path: string, identifier: string): string[] {
  return ["codesign", "--force", "-s", "-", "--identifier", identifier, path];
}

function stageDarwinSqlite(outDir: string): void {
  const prebuilt = process.env["NIMBUS_SQLITE_PATH"];
  if (prebuilt !== undefined && prebuilt !== "") {
    copyFileSync(prebuilt, join(outDir, "libsqlite3.dylib"));
    return;
  }
  run([
    process.execPath,
    join(REPO_ROOT, "scripts", "build-sqlite-darwin.ts"),
    "--dest",
    outDir,
    "--work",
    join(outDir, ".sqlite-build"),
  ]);
}

function stageSandboxHelper(platform: NodeJS.Platform, outDir: string): void {
  const native = join(REPO_ROOT, "packages", "gateway", "src-native");
  if (platform === "win32") {
    run([process.execPath, "run", "build:sandbox-helper:win32"]);
    const exe = "nimbus-sandbox-helper.exe";
    copyFileSync(join(native, "sandbox-helper-win32", exe), join(outDir, exe));
  } else if (platform === "linux") {
    run([process.execPath, "run", "build:sandbox-helper"]);
    const bin = "nimbus-sandbox-helper";
    copyFileSync(join(native, "sandbox-helper", bin), join(outDir, bin));
  }
}

export function buildDevInputs(platform: NodeJS.Platform = process.platform): {
  gatewayPath: string;
  cliPath: string;
  sidecarDir: string;
} {
  const outDir = DEV_BUILD_DIR;
  mkdirSync(outDir, { recursive: true });
  const ext = exeExt(platform);
  const gatewayPath = join(outDir, `nimbus-gateway${ext}`);
  const cliPath = join(outDir, `nimbus${ext}`);
  run([process.execPath, "run", "build:console"]);
  // The gateway embeds the pre-bundled workers (`src/workers/embedded-workers.ts`); `bun build
  // --compile` does not rebuild them, so a stale bundle would hide a worker edit. Same step, same
  // place, as `packages/gateway/compile-gateway.ts`.
  run([process.execPath, "run", "build:workers"]);
  compile("gateway", gatewayPath);
  compile("cli", cliPath);
  if (platform === "darwin") {
    run(adhocSignCommand(gatewayPath, "dev.nimbus.gateway"));
    run(adhocSignCommand(cliPath, "dev.nimbus.cli"));
  }
  run([process.execPath, join(REPO_ROOT, "scripts", "copy-vec0-sidecar.ts"), "--dest", outDir]);
  if (platform === "darwin") stageDarwinSqlite(outDir);
  stageSandboxHelper(platform, outDir);
  return { gatewayPath, cliPath, sidecarDir: outDir };
}

export function hostIo(): CliIo {
  return {
    platform: process.platform,
    hostTriple: rustHostTriple,
    runDev: () => buildDevInputs(process.platform),
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  };
}
