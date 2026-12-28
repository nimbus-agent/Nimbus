/** The `.rpm`, staged and built by rpmbuild from the rendered spec. */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderRpmSpec } from "../release/rpm-spec.ts";
import {
  type Build,
  channelWrapper,
  hasVec0,
  stageBinaries,
  stageSandboxHelper,
} from "./staging.ts";

/**
 * Build the `.rpm` via rpmbuild: stage the binaries, helper, and yum-channel
 * wrappers into a temp dir, render the spec, and shell out to rpmbuild.
 * Cleans up the stage on both success and failure.
 */
export function buildRpm(build: Build, rpmbuildBin: string): string {
  const { repoRoot, outRoot, version } = build;
  const stage = join(outRoot, "rpm-stage");
  const rpmBinDir = join(stage, "bin");
  const wrapperDir = join(stage, "wrappers");
  mkdirSync(rpmBinDir, { recursive: true });
  mkdirSync(wrapperDir, { recursive: true });

  // Stage the binaries (and the helper, wherever it was resolved from) into one
  // dir so the spec's source paths always exist. The helper may come from
  // --sandbox-helper or the built src-native path, not necessarily bundleDir.
  stageBinaries(build, rpmBinDir);
  stageSandboxHelper(build, rpmBinDir);
  writeFileSync(join(wrapperDir, "nimbus"), channelWrapper("yum", "nimbus"), "utf8");
  writeFileSync(
    join(wrapperDir, "nimbus-gateway"),
    channelWrapper("yum", "nimbus-gateway"),
    "utf8",
  );

  const spec = renderRpmSpec({ version, binDir: rpmBinDir, wrapperDir, hasVec0: hasVec0(build) });
  const specPath = join(stage, "nimbus-headless.spec");
  writeFileSync(specPath, spec, "utf8");

  const rpmName = `nimbus-headless-${version}-x86_64.rpm`;
  const rpmPath = join(outRoot, rpmName);
  const res = spawnSync(
    rpmbuildBin,
    [
      "-bb",
      "--quiet",
      "--target",
      "x86_64",
      "--define",
      `_topdir ${join(stage, "top")}`,
      "--define",
      `_rpmdir ${outRoot}`,
      "--define",
      `_rpmfilename ${rpmName}`,
      specPath,
    ],
    { stdio: "inherit", cwd: repoRoot },
  );
  if (res.status !== 0 || !existsSync(rpmPath)) {
    rmSync(stage, { recursive: true, force: true });
    if (res.status === null) {
      console.error(
        `package-linux-installers: could not spawn rpmbuild at '${rpmbuildBin}' — not found or not executable.\n` +
          "  Pass --rpmbuild <path>, or install it (sudo apt-get install rpm).",
      );
    } else {
      console.error(
        `package-linux-installers: rpmbuild failed (exit ${res.status}).\n` +
          "  Install rpm 4.14 or later (sudo apt-get install rpm), or pass --rpmbuild <path>.",
      );
    }
    // Not `??`: a build that exits 0 and writes no package is still a failure.
    process.exit(res.status || 1);
  }
  rmSync(stage, { recursive: true, force: true });
  return rpmPath;
}
