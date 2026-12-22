/** What every installer layout is built from, and the files each one stages beside the gateway. */

import { chmodSync, copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";

/** The inputs of one packaging run. */
export interface Build {
  readonly repoRoot: string;
  readonly outRoot: string;
  readonly version: string;
  readonly gw: string;
  readonly cli: string;
  /**
   * The sqlite-vec loadable extension. `tryLoadFromSidecar()` resolves it from
   * `dirname(process.execPath)`, so every layout has to place it beside `nimbus-gateway`.
   * Optional: a bundle built on a machine where `bun install` skipped the platform binary still
   * packages, it just ships without semantic memory.
   */
  readonly vec0: string;
  readonly sandboxHelper: string;
}

export function hasVec0(build: Build): boolean {
  return existsSync(build.vec0);
}

/** Copy the two binaries, and the vec0 sidecar when the bundle carries one, into a staged directory. */
export function stageBinaries(build: Build, binDir: string): void {
  copyFileSync(build.gw, join(binDir, "nimbus-gateway"));
  copyFileSync(build.cli, join(binDir, "nimbus"));
  if (hasVec0(build)) copyFileSync(build.vec0, join(binDir, "vec0.so"));
}

export function markExecutable(binDir: string): void {
  chmodSync(join(binDir, "nimbus-gateway"), 0o755);
  chmodSync(join(binDir, "nimbus"), 0o755);
}

/** Copy the helper into a staged bin directory. Mode 755, no file capability and no setuid bit. */
export function stageSandboxHelper(build: Build, binDir: string): void {
  const staged = join(binDir, "nimbus-sandbox-helper");
  copyFileSync(build.sandboxHelper, staged);
  chmodSync(staged, 0o755);
}

/**
 * Render a `/usr/local/bin` launcher that stamps the distribution channel and
 * disables the self-updater, then execs the real binary under `/usr/lib/nimbus/bin`.
 */
export function channelWrapper(channel: string, target: string): string {
  return (
    "#!/bin/sh\n" +
    `export NIMBUS_DISTRIBUTION_CHANNEL=${channel}\n` +
    "export NIMBUS_UPDATER_DISABLE=1\n" +
    `exec /usr/lib/nimbus/bin/${target} "$@"\n`
  );
}
