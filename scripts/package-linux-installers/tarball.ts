/** The portable `.tar.gz`: binaries, install scripts, README and the Linux post-install script. */

import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bwrapApparmorInstallShell } from "../../packages/cli/src/commands/doctor-bwrap.ts";
import { type Build, markExecutable, stageBinaries, stageSandboxHelper } from "./staging.ts";

const TAR_BIN = "/usr/bin/tar";

/**
 * Render the tarball's `linux-postinstall.sh`: a bubblewrap pre-check, and the AppArmor profile
 * bubblewrap needs on current Ubuntu.
 */
function linuxPostInstallScript(): string {
  return `#!/bin/sh
# Linux post-install for Nimbus tarball — bubblewrap pre-check + its AppArmor profile.
# Run after install.sh has copied binaries into ~/.local/bin/.
set -eu

if ! command -v bwrap >/dev/null 2>&1; then
    cat <<EOF
========================================================================
WARNING: Nimbus will not start without bubblewrap.
Install before running:
  Debian/Ubuntu: sudo apt install bubblewrap
  Fedora/RHEL:   sudo dnf install bubblewrap
  Arch:          sudo pacman -S bubblewrap
========================================================================
EOF
fi

${bwrapApparmorInstallShell(true)}
echo "Linux post-install checks complete."
`;
}

/**
 * Build the portable `.tar.gz`: binaries under `bin/` plus the README,
 * install/uninstall scripts, and the Linux post-install script.
 */
export function buildTarball(build: Build, tgzName: string): string {
  const { repoRoot, outRoot } = build;
  const tarStage = join(outRoot, "tar-stage");
  const tarBin = join(tarStage, "bin");
  mkdirSync(tarBin, { recursive: true });
  stageBinaries(build, tarBin);
  markExecutable(tarBin);
  stageSandboxHelper(build, tarBin);
  writeFileSync(
    join(tarStage, "README.txt"),
    `Nimbus headless bundle (Linux x64)

Runtime dependency: bubblewrap (sudo apt install bubblewrap / dnf install
bubblewrap / pacman -S bubblewrap). The Gateway refuses to spawn extensions
without it.

Run ./install.sh, or add the bin/ directory to PATH. Keep the files in bin/
together: the Gateway looks for nimbus-sandbox-helper beside itself, and without it
a connector that declares a network reaches the whole internet rather than only
the hosts it declared. "nimbus doctor" reports this.

On Ubuntu 23.10 and later, also run ./linux-postinstall.sh after install.sh. It
asks for sudo to install the AppArmor profile bubblewrap needs there; without it
nothing sandboxed can start. "nimbus doctor" reports this and prints the commands.
`,
    "utf8",
  );

  const installSrcDir = join(repoRoot, "scripts", "install", "unix");
  copyFileSync(join(installSrcDir, "install.sh"), join(tarStage, "install.sh"));
  copyFileSync(join(installSrcDir, "uninstall.sh"), join(tarStage, "uninstall.sh"));
  chmodSync(join(tarStage, "install.sh"), 0o755);
  chmodSync(join(tarStage, "uninstall.sh"), 0o755);

  writeFileSync(join(tarStage, "linux-postinstall.sh"), linuxPostInstallScript(), "utf8");
  chmodSync(join(tarStage, "linux-postinstall.sh"), 0o755);

  const tgzPath = join(outRoot, tgzName);
  const tar = spawnSync(
    TAR_BIN,
    [
      "-czf",
      tgzPath,
      "-C",
      tarStage,
      "bin",
      "README.txt",
      "install.sh",
      "uninstall.sh",
      "linux-postinstall.sh",
    ],
    {
      stdio: "inherit",
      cwd: repoRoot,
    },
  );
  if (tar.status !== 0) {
    process.exit(tar.status ?? 1);
  }
  rmSync(tarStage, { recursive: true, force: true });
  return tgzPath;
}
