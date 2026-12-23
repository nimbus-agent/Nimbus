import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";

import {
  readVaultBackend,
  type SealedKeySource,
  writeSealedVaultTable,
} from "../../config/vault-backend.ts";
import { PlatformInitError } from "../../platform/errors.ts";
import type { LinuxVaultState } from "../../platform/index.ts";
import type { PlatformPaths } from "../../platform/paths.ts";
import { type MachineKey, readMachineKey } from "./machine-key.ts";
import {
  assertVaultFolder,
  SealedFileVault,
  sealedVaultDir,
  sealedVaultExists,
} from "./sealed-file-vault.ts";
import { acquireStoreLock, type StoreLock } from "./store-lock.ts";

export type VaultSetupArgs = {
  readonly keyFile: string;
  /** The store is made from `keyFile`, but every later start reads the key from systemd. */
  readonly systemdCredential: boolean;
  readonly startEmpty: boolean;
};

export type VaultSetupDeps = {
  readonly paths: PlatformPaths;
  readonly platform: NodeJS.Platform;
  readonly gatewayAnswers: () => Promise<boolean>;
  readonly keyringState: () => Promise<LinuxVaultState>;
  readonly keyringKeys: () => Promise<readonly string[]>;
  readonly out: (line: string) => void;
};

export function parseVaultSetupArgs(args: readonly string[]): VaultSetupArgs {
  let keyFile: string | undefined;
  let systemdCredential = false;
  let startEmpty = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--key-file") {
      i += 1;
      keyFile = args[i];
    } else if (a === "--systemd-credential") systemdCredential = true;
    else if (a === "--start-empty") startEmpty = true;
    else throw new PlatformInitError(`Unknown option: ${String(a)}`);
  }
  if (keyFile === undefined || !isAbsolute(keyFile)) {
    throw new PlatformInitError("--key-file needs an absolute path.");
  }
  // The config reader keeps a backslash as it is, so these could not be written and read back.
  if (/["\\\p{Cc}]/u.test(keyFile)) {
    throw new PlatformInitError(
      "The key file's path cannot hold a quote, a backslash or a control character.",
    );
  }
  return { keyFile, systemdCredential, startEmpty };
}

/** The states in which no keyring answers, so none of Nimbus's credentials can be in one now. */
const NO_KEYRING: ReadonlySet<LinuxVaultState> = new Set<LinuxVaultState>([
  "not-installed",
  "no-session-bus",
  "no-secret-service",
  "no-collection",
]);

const EXPORT_FIRST =
  "Run `nimbus data export` with the gateway on the keyring first, then import after the switch, or pass --start-empty to leave them behind.";

async function assertNothingLeftInKeyring(deps: VaultSetupDeps): Promise<void> {
  const state = await deps.keyringState();
  if (NO_KEYRING.has(state)) return;
  if (state !== "ok") {
    throw new PlatformInitError(
      `This machine has a keyring that Nimbus cannot look into, so it may hold credentials. ${EXPORT_FIRST}`,
    );
  }
  const count = (await deps.keyringKeys()).length;
  if (count > 0) {
    throw new PlatformInitError(
      `The keyring holds ${String(count)} Nimbus credential(s), and the sealed vault starts empty. ${EXPORT_FIRST}`,
    );
  }
}

function sameSource(a: SealedKeySource, b: SealedKeySource): boolean {
  return a.kind === "key-file" ? b.kind === "key-file" && a.path === b.path : a.kind === b.kind;
}

/** Opens the store with the key, making it first when there is none. True when it was made now. */
async function makeOrReconnect(
  args: VaultSetupArgs,
  deps: VaultSetupDeps,
  key: MachineKey["key"],
  lock: StoreLock,
): Promise<boolean> {
  const vaultDir = sealedVaultDir(deps.paths.configDir);
  const isNew = !sealedVaultExists(vaultDir);
  if (isNew) {
    if (!args.startEmpty) await assertNothingLeftInKeyring(deps);
    SealedFileVault.create(vaultDir, key, lock);
  }
  // Proves the file on disk opens with this key before nimbus.toml names it.
  SealedFileVault.open(vaultDir, key, lock);
  return isNew;
}

/**
 * `nimbus vault use sealed-file`. The store comes before the config: a crash between the two leaves
 * Nimbus on the store it had, and running the command again reconnects to the one already made.
 */
export async function setUpSealedVault(args: VaultSetupArgs, deps: VaultSetupDeps): Promise<void> {
  if (deps.platform !== "linux") throw new PlatformInitError("The sealed vault is for Linux only.");
  if (deps.paths.demo === true) {
    throw new PlatformInitError(
      "The demo keeps its credentials in memory; it cannot use a sealed vault.",
    );
  }
  if (!existsSync(args.keyFile)) {
    throw new PlatformInitError(
      `There is no key file at ${args.keyFile}. Make one with:\n  (umask 077; head -c 32 /dev/urandom | base64 > '${args.keyFile.replaceAll("'", String.raw`'\''`)}')`,
    );
  }
  const source: SealedKeySource = args.systemdCredential
    ? { kind: "systemd-credential" }
    : { kind: "key-file", path: args.keyFile };
  const now = readVaultBackend(deps.paths.configDir);
  if (now.kind === "sealed-file" && !sameSource(now.source, source)) {
    throw new PlatformInitError(
      "nimbus.toml already names a sealed vault with another key source. Change its [vault] table by hand.",
    );
  }
  if (await deps.gatewayAnswers()) {
    throw new PlatformInitError("The gateway is running. Stop it first (nimbus stop).");
  }
  const { key } = readMachineKey({ kind: "key-file", path: args.keyFile }, deps.paths);
  assertVaultFolder(sealedVaultDir(deps.paths.configDir));
  const lock = acquireStoreLock(sealedVaultDir(deps.paths.configDir));
  let isNew: boolean;
  try {
    isNew = await makeOrReconnect(args, deps, key, lock);
    if (now.kind === "system") writeSealedVaultTable(deps.paths.configDir, source);
  } finally {
    lock.release();
  }
  deps.out(
    isNew
      ? "Nimbus now keeps its credentials in a sealed file. It starts empty."
      : "Nimbus is connected to the sealed vault that was already here. Nothing in it changed.",
  );
  deps.out(
    args.systemdCredential
      ? "Give systemd the key as the credential `nimbus-vault-key`, and start Nimbus with systemctl."
      : `Its key stays in ${args.keyFile}. Keep that file out of backups of your Nimbus folder.`,
  );
  deps.out(
    "Nobody can recover the credentials without the key, and the key you sign shares with cannot be made again. Back up with: nimbus data export",
  );
}
