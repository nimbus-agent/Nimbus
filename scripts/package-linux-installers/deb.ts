/** The `.deb`: its control file and the maintainer scripts that manage the AppArmor profile. */

import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  bwrapApparmorInstallShell,
  bwrapApparmorRemoveShell,
} from "../../packages/cli/src/commands/doctor-bwrap.ts";
import {
  type Build,
  channelWrapper,
  markExecutable,
  stageBinaries,
  stageSandboxHelper,
} from "./staging.ts";

const DPKG_DEB_BIN = "/usr/bin/dpkg-deb";

/**
 * Build the bespoke `.deb`: real binaries under `/usr/lib/nimbus/bin`,
 * apt-channel-stamped wrappers in `/usr/local/bin`, a postinst that installs the
 * AppArmor profile for bubblewrap, and a postrm that removes the profile.
 */
export function buildDeb(build: Build): string {
  const { repoRoot, outRoot, version } = build;
  const debName = `nimbus-headless_${version}_amd64.deb`;
  const debRoot = join(outRoot, "deb-stage");
  const debInst = join(debRoot, "usr", "lib", "nimbus", "bin");
  const debBin = join(debRoot, "usr", "local", "bin");
  mkdirSync(debInst, { recursive: true });
  mkdirSync(debBin, { recursive: true });
  stageBinaries(build, debInst);
  markExecutable(debInst);
  stageSandboxHelper(build, debInst);

  writeFileSync(join(debBin, "nimbus"), channelWrapper("apt", "nimbus"), "utf8");
  writeFileSync(join(debBin, "nimbus-gateway"), channelWrapper("apt", "nimbus-gateway"), "utf8");
  chmodSync(join(debBin, "nimbus"), 0o755);
  chmodSync(join(debBin, "nimbus-gateway"), 0o755);

  mkdirSync(join(debRoot, "DEBIAN"), { recursive: true });
  writeFileSync(
    join(debRoot, "DEBIAN", "control"),
    [
      "Package: nimbus-headless",
      `Version: ${version}`,
      "Section: utils",
      "Priority: optional",
      "Architecture: amd64",
      "Depends: bubblewrap",
      "Maintainer: Nimbus Contributors <https://github.com/nimbus-dev/Nimbus>",
      "Description: Nimbus CLI and headless Gateway (local-first agent framework)",
      " Installs nimbus and nimbus-gateway under /usr/lib/nimbus/bin with wrappers in /usr/local/bin.",
      " The sandbox helper holds no capability of its own; it runs inside bubblewrap's namespaces,",
      " so the Gateway can enforce per-host network filtering without running as root.",
      "",
    ].join("\n"),
    "utf8",
  );

  // $2 is the version being replaced, so this prints on an upgrade and not on a first install.
  const postinst = `#!/bin/sh
set -e
${bwrapApparmorInstallShell(false)}if [ "$1" = "configure" ] && [ -n "$2" ]; then
    echo "If a Nimbus gateway is running, restart it: nimbus stop, then nimbus start. Until then it keeps its old code and nimbus doctor reports its old sandbox posture."
fi
exit 0
`;
  writeFileSync(join(debRoot, "DEBIAN", "postinst"), postinst, "utf8");
  chmodSync(join(debRoot, "DEBIAN", "postinst"), 0o755);

  // Only on remove and purge: an upgrade also runs postrm, and must keep the profile.
  const postrm = `#!/bin/sh
set -e
case "$1" in
    remove|purge)
${bwrapApparmorRemoveShell(false)}        ;;
esac
exit 0
`;
  writeFileSync(join(debRoot, "DEBIAN", "postrm"), postrm, "utf8");
  chmodSync(join(debRoot, "DEBIAN", "postrm"), 0o755);

  const debPath = join(outRoot, debName);
  const dpkg = spawnSync(DPKG_DEB_BIN, ["--build", "--root-owner-group", debRoot, debPath], {
    stdio: "inherit",
    cwd: repoRoot,
  });
  if (dpkg.status !== 0) {
    console.error("package-linux-installers: dpkg-deb failed (install dpkg-deb on Debian/Ubuntu)");
    process.exit(dpkg.status ?? 1);
  }
  rmSync(debRoot, { recursive: true, force: true });
  return debPath;
}
