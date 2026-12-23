import type { SealedKeySource } from "../../config/vault-backend.ts";
import type { PlatformPaths } from "../../platform/paths.ts";
import { hidePathsFromSandbox } from "../../platform/sandbox/hidden-paths.ts";
import { readMachineKey } from "./machine-key.ts";
import { readHandedSecret } from "./passphrase-source.ts";
import { assertVaultFolder, SealedFileVault, sealedVaultDir } from "./sealed-file-vault.ts";
import { clearVaultKey, type VaultKey } from "./sealed-format.ts";
import { acquireStoreLock } from "./store-lock.ts";

/** The key, and the paths that would show it to a child. */
async function readKey(
  paths: PlatformPaths,
  source: SealedKeySource,
  passphraseFd: string | undefined,
): Promise<{ key: VaultKey; secretPaths: readonly string[] }> {
  if (source.kind === "passphrase") {
    return { key: { passphrase: await readHandedSecret(passphraseFd) }, secretPaths: [] };
  }
  const { key, realPath } = readMachineKey(source, paths);
  return { key, secretPaths: [realPath] };
}

/**
 * The gateway's one way in: the owner's key, the lock, the store, and nothing on failure (I71).
 * `passphraseFd` is what `takePassphraseFd` took from the environment.
 */
export async function openSealedVault(
  paths: PlatformPaths,
  source: SealedKeySource,
  passphraseFd: string | undefined,
): Promise<SealedFileVault> {
  const vaultDir = sealedVaultDir(paths.configDir);
  const { key, secretPaths } = await readKey(paths, source, passphraseFd);
  // Before the first child can start, and kept when the open fails.
  hidePathsFromSandbox([vaultDir, ...secretPaths]);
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
    clearVaultKey(key);
  }
}
