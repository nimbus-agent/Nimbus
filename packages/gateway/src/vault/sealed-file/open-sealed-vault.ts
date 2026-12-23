import type { SealedKeySource } from "../../config/vault-backend.ts";
import type { PlatformPaths } from "../../platform/paths.ts";
import { hidePathsFromSandbox } from "../../platform/sandbox/hidden-paths.ts";
import { readMachineKey } from "./machine-key.ts";
import { assertVaultFolder, SealedFileVault, sealedVaultDir } from "./sealed-file-vault.ts";
import { acquireStoreLock } from "./store-lock.ts";

/** The gateway's one way in: the machine's key, the lock, the store, and nothing on failure (I71). */
export function openSealedVault(paths: PlatformPaths, source: SealedKeySource): SealedFileVault {
  const vaultDir = sealedVaultDir(paths.configDir);
  const { key, realPath } = readMachineKey(source, paths);
  // Before the first child can start, and kept when the open fails.
  hidePathsFromSandbox([vaultDir, realPath]);
  try {
    assertVaultFolder(vaultDir);
    const lock = acquireStoreLock(vaultDir);
    try {
      return SealedFileVault.open(vaultDir, key, lock);
    } catch (e) {
      lock.release();
      throw e;
    }
  } finally {
    key.fill(0);
  }
}
