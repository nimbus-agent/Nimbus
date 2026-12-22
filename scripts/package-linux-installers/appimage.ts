/** The `.AppImage`, assembled as an AppDir and packed by appimagetool. */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Build, markExecutable, stageBinaries, stageSandboxHelper } from "./staging.ts";

/** The version, and a hash of the binaries in case two builds carry one version. */
function appImageBuildId(version: string, binDir: string): string {
  const hash = createHash("sha256");
  for (const name of ["nimbus", "nimbus-gateway", "nimbus-sandbox-helper"]) {
    hash.update(readFileSync(join(binDir, name)));
  }
  return `${version}-${hash.digest("hex").slice(0, 16)}`;
}

/**
 * Build the `.AppImage` from a staged AppDir (AppRun + desktop entry + icon +
 * binaries) using the provided appimagetool.
 */
export function buildAppImage(build: Build, toolPath: string): string {
  const { repoRoot, outRoot, version } = build;
  const appDirName = `nimbus-headless-${version}.AppDir`;
  const appDir = join(outRoot, appDirName);
  const usrBin = join(appDir, "usr", "bin");
  const usrShare = join(appDir, "usr", "share", "applications");

  mkdirSync(usrBin, { recursive: true });
  mkdirSync(usrShare, { recursive: true });

  stageBinaries(build, usrBin);
  markExecutable(usrBin);
  // Beside the gateway, which is where `resolveHelperPath` looks. The outer `bwrap` binds this one
  // file at a fixed path, so it does not matter that the AppImage's mount is not in the sandbox.
  stageSandboxHelper(build, usrBin);

  const appRunSrc = join(repoRoot, "scripts", "linux", "nimbus-headless.AppRun");
  const appRunDst = join(appDir, "AppRun");
  copyFileSync(appRunSrc, appRunDst);
  chmodSync(appRunDst, 0o755);
  // Names the directory AppRun copies these binaries into, so a different build gets its own copy.
  writeFileSync(join(appDir, "build-id"), appImageBuildId(version, usrBin), "utf8");

  const desktopSrc = join(repoRoot, "scripts", "linux", "nimbus-headless.desktop");
  const desktopContent = readFileSync(desktopSrc, "utf8").replaceAll("{{VERSION}}", version);
  const desktopDst = join(appDir, "nimbus-headless.desktop");
  writeFileSync(desktopDst, desktopContent, "utf8");
  writeFileSync(join(usrShare, "nimbus-headless.desktop"), desktopContent, "utf8");

  const iconSrc = join(repoRoot, "scripts", "linux", "nimbus-headless.png");
  copyFileSync(iconSrc, join(appDir, "nimbus-headless.png"));

  const appImageName = `nimbus-headless-${version}-x86_64.AppImage`;
  const appImagePath = join(outRoot, appImageName);

  const result = spawnSync(toolPath, [appDir, appImagePath], {
    stdio: "inherit",
    cwd: repoRoot,
  });
  if (result.status !== 0) {
    console.error(
      `package-linux-installers: appimagetool failed (exit ${result.status ?? "null"})`,
    );
    process.exit(result.status ?? 1);
  }
  rmSync(appDir, { recursive: true, force: true });
  return appImagePath;
}
