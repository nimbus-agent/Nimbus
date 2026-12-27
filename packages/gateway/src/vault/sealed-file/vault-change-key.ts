import { prepareVaultKeyFileChange, readVaultBackend } from "../../config/vault-backend.ts";
import { PlatformInitError } from "../../platform/errors.ts";
import { syncFolder } from "../../platform/open-file.ts";
import type { PlatformFolders } from "../../platform/paths.ts";
import { bytesEqualConstantTime } from "../../util/timing-safe-compare.ts";
import { type MachineKey, readMachineKey } from "./machine-key.ts";
import { assertNewPassphrase, MAX_PASSPHRASE_BYTES, splitOldAndNew } from "./passphrase-source.ts";
import { assertVaultFolder, SealedFileVault, sealedVaultDir } from "./sealed-file-vault.ts";
import type { VaultKey } from "./sealed-format.ts";
import { acquireStoreLock, type StoreLock } from "./store-lock.ts";
import {
  assertPathCanBeConfigured,
  assertSealedVaultUsable,
  type VaultSetupDeps,
} from "./vault-setup.ts";

export type ChangeKeyArgs = { readonly keyFile?: string; readonly newKeyFile?: string };

const WRONG_OLD =
  "The old key or passphrase does not open the sealed vault, or the file was changed. Nothing was changed.";
const SAME = "The new key is the same as the old one.";

export function parseChangeKeyArgs(args: readonly string[]): ChangeKeyArgs {
  const out: { keyFile?: string; newKeyFile?: string } = {};
  for (let i = 0; i < args.length; i += 2) {
    const [name, value] = [args[i], args[i + 1]];
    if (name !== "--key-file" && name !== "--new-key-file") {
      throw new PlatformInitError(`Unknown option: ${String(name)}`);
    }
    assertPathCanBeConfigured(name, value);
    if (name === "--key-file") out.keyFile = value;
    else out.newKeyFile = value;
  }
  return out;
}

function lockStore(vaultDir: string): StoreLock {
  assertVaultFolder(vaultDir);
  return acquireStoreLock(vaultDir);
}

function machineKey(path: string, paths: PlatformFolders): MachineKey["key"] {
  return readMachineKey({ kind: "key-file", path }, paths).key;
}

/** The old key, or null when it cannot be read: after an interrupted run its file may be gone. */
function oldMachineKey(
  path: string,
  paths: PlatformFolders,
): { key: MachineKey["key"] | null; why: string } {
  try {
    return { key: machineKey(path, paths), why: WRONG_OLD };
  } catch (e) {
    if (e instanceof PlatformInitError) return { key: null, why: e.message };
    throw e;
  }
}

/**
 * A store whose key file `nimbus.toml` names: the store changes first, then the config. A crash
 * between the two leaves the store on the new key, so running the same command again finds that the
 * new key opens it and only finishes the config. Neither key file is ever changed or deleted.
 */
function changeConfiguredKeyFile(
  vaultDir: string,
  oldPath: string,
  newPath: string,
  paths: PlatformFolders,
): void {
  const next = machineKey(newPath, paths);
  const { key: old, why } = oldMachineKey(oldPath, paths);
  try {
    if (old !== null && bytesEqualConstantTime(old, next)) throw new PlatformInitError(SAME);
    const writeConfig = prepareVaultKeyFileChange(paths.configDir, oldPath, newPath);
    const lock = lockStore(vaultDir);
    try {
      const changed = old !== null && SealedFileVault.changeKey(vaultDir, old, next, lock);
      if (!changed) {
        if (!SealedFileVault.opens(vaultDir, next)) throw new PlatformInitError(why);
        // The earlier run may have stopped before the store was durable; the config must not be first.
        syncFolder(vaultDir);
      }
      writeConfig();
    } finally {
      lock.release();
    }
  } finally {
    old?.fill(0);
    next.fill(0);
  }
}

/**
 * False when the store already opened with the new key and only had to be made durable: an earlier
 * run may have stopped between the two. Then the old key is not looked at, so do not call it right.
 */
function changeOrFinish(vaultDir: string, old: VaultKey, next: VaultKey): boolean {
  const lock = lockStore(vaultDir);
  try {
    if (SealedFileVault.changeKey(vaultDir, old, next, lock)) return true;
    if (!SealedFileVault.opens(vaultDir, next)) throw new PlatformInitError(WRONG_OLD);
    syncFolder(vaultDir);
    return false;
  } finally {
    lock.release();
  }
}

/** systemd supplies the key, so there is no config to follow: the owner replaces the credential. */
function changeSystemdKey(
  vaultDir: string,
  oldPath: string,
  newPath: string,
  paths: PlatformFolders,
): boolean {
  const next = machineKey(newPath, paths);
  const old = machineKey(oldPath, paths);
  try {
    if (bytesEqualConstantTime(old, next)) throw new PlatformInitError(SAME);
    return changeOrFinish(vaultDir, old, next);
  } finally {
    old.fill(0);
    next.fill(0);
  }
}

async function changePassphrase(vaultDir: string, deps: VaultSetupDeps): Promise<boolean> {
  const { old, next } = splitOldAndNew(await deps.secret(2 * MAX_PASSPHRASE_BYTES + 1));
  try {
    assertNewPassphrase(next);
    if (bytesEqualConstantTime(old, next)) throw new PlatformInitError(SAME);
    return changeOrFinish(vaultDir, { passphrase: old }, { passphrase: next });
  } finally {
    old.fill(0);
    next.fill(0);
  }
}

const OLD_COPIES = "The old one still opens copies made before now.";
const ALREADY = "The vault already opened with the new one, so only that is confirmed.";

/** `nimbus vault change-key`. It never changes which KIND of key opens the store. */
export async function changeVaultKey(args: ChangeKeyArgs, deps: VaultSetupDeps): Promise<void> {
  await assertSealedVaultUsable(deps);
  const backend = readVaultBackend(deps.paths.configDir);
  if (backend.kind !== "sealed-file") {
    throw new PlatformInitError("nimbus.toml names no sealed vault, so there is no key to change.");
  }
  const vaultDir = sealedVaultDir(deps.paths.configDir);
  const { source } = backend;
  const { keyFile, newKeyFile } = args;
  if (source.kind === "passphrase") {
    if (keyFile !== undefined || newKeyFile !== undefined) {
      throw new PlatformInitError("This vault opens with a passphrase, so it takes no key file.");
    }
    const changed = await changePassphrase(vaultDir, deps);
    deps.out(changed ? `The passphrase is changed. ${OLD_COPIES}` : ALREADY);
    return;
  }
  if (newKeyFile === undefined) throw new PlatformInitError("--new-key-file is needed.");
  if (source.kind === "key-file") {
    if (keyFile !== undefined) {
      throw new PlatformInitError(
        "nimbus.toml already names the old key; give --new-key-file only.",
      );
    }
    changeConfiguredKeyFile(vaultDir, source.path, newKeyFile, deps.paths);
    deps.out(`The vault's key is now ${newKeyFile}, and nimbus.toml names it. ${OLD_COPIES}`);
    return;
  }
  if (keyFile === undefined) {
    throw new PlatformInitError(
      "systemd holds this vault's key: give the old one with --key-file.",
    );
  }
  const changed = changeSystemdKey(vaultDir, keyFile, newKeyFile, deps.paths);
  deps.out(
    `${changed ? "The vault's key is changed." : ALREADY} Give systemd the new one as the credential \`nimbus-vault-key\` before you start Nimbus. ${OLD_COPIES}`,
  );
}

/** Whether the passphrase opens the store, asked by `nimbus update` while the gateway still runs. */
export async function checkVaultPassphrase(deps: VaultSetupDeps): Promise<boolean> {
  const passphrase = await deps.secret(MAX_PASSPHRASE_BYTES);
  try {
    return SealedFileVault.opens(sealedVaultDir(deps.paths.configDir), { passphrase });
  } finally {
    passphrase.fill(0);
  }
}
