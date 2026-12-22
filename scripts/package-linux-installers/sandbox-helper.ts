/** Finds, or builds, the Linux sandbox helper every package ships. */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Resolve the Linux sandbox helper to bundle: an explicit `--sandbox-helper`, else one the bundle
 * carries, else one built from `src-native`. There is no way to build without it: a package with no
 * helper would hand every connector that declares a network the whole internet.
 */
export function resolveSandboxHelper(input: {
  readonly repoRoot: string;
  readonly bundleDir: string;
  readonly override: string | undefined;
  readonly makeBin: string;
}): string {
  const { repoRoot, bundleDir, override: sandboxHelperOverride, makeBin } = input;
  if (sandboxHelperOverride !== undefined) {
    const p = resolve(repoRoot, sandboxHelperOverride);
    if (!existsSync(p)) {
      console.error(`package-linux-installers: --sandbox-helper not found at ${p}`);
      process.exit(1);
    }
    return p;
  }
  const bundled = join(bundleDir, "nimbus-sandbox-helper");
  if (existsSync(bundled)) {
    return bundled;
  }
  const helperDir = join(repoRoot, "packages", "gateway", "src-native", "sandbox-helper");
  const built = join(helperDir, "nimbus-sandbox-helper");
  const make = spawnSync(makeBin, ["-C", helperDir], { stdio: "inherit", cwd: repoRoot });
  if (make.status !== 0 || !existsSync(built)) {
    console.error(
      `package-linux-installers: could not build nimbus-sandbox-helper with ${makeBin}.\n` +
        "  Every package ships it. Install a C99 compiler and a static libc (build-essential),\n" +
        "  or pass --sandbox-helper <path> with a pre-built binary.",
    );
    process.exit(1);
  }
  return built;
}
