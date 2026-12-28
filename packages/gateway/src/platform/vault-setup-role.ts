import { connect } from "node:net";
import { LinuxSecretToolVault } from "../vault/linux.ts";
import { readHandedSecret, takePassphraseFd } from "../vault/sealed-file/passphrase-source.ts";
import {
  changeVaultKey,
  checkVaultPassphrase,
  parseChangeKeyArgs,
} from "../vault/sealed-file/vault-change-key.ts";
import {
  parseVaultSetupArgs,
  setUpSealedVault,
  type VaultSetupDeps,
} from "../vault/sealed-file/vault-setup.ts";
import { ensurePlatformDirectories } from "./dirs.ts";
import { PlatformInitError } from "./errors.ts";
import { linuxKeyringState } from "./index.ts";
import { createLinuxFolders } from "./paths.ts";

const CONNECT_TIMEOUT_MS = 2000;

/** True when something accepts a connection on the gateway's socket. */
export function socketAnswers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    const done = (answer: boolean): void => {
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => done(true));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function runOperation(op: string | undefined, args: readonly string[], deps: VaultSetupDeps) {
  switch (op) {
    case "create":
      return setUpSealedVault(parseVaultSetupArgs(args), deps);
    case "change-key":
      return changeVaultKey(parseChangeKeyArgs(args), deps);
    case "check":
      if (!(await checkVaultPassphrase(deps))) {
        throw new PlatformInitError("That passphrase does not open the sealed vault.");
      }
      return;
    default:
      throw new PlatformInitError(`Unknown operation: ${String(op)}`);
  }
}

/**
 * The `__nimbus-vault-setup` role of the gateway executable, run by `nimbus vault use`, `nimbus vault
 * change-key` and the check in `nimbus update`: the CLI never opens a credential store itself, so the
 * gateway stays the only Vault writer.
 */
export async function runVaultSetupRole(
  args: readonly string[],
  readSecret: typeof readHandedSecret = readHandedSecret,
): Promise<void> {
  const passphraseFd = takePassphraseFd();
  try {
    const [op, ...rest] = args;
    const paths = createLinuxFolders();
    if (process.platform === "linux" && paths.demo !== true) await ensurePlatformDirectories(paths);
    await runOperation(op, rest, {
      paths,
      platform: process.platform,
      gatewayAnswers: () => socketAnswers(paths.socketPath),
      keyringState: linuxKeyringState,
      keyringKeys: () => new LinuxSecretToolVault().listKeysOrNull(),
      secret: (maxBytes) => readSecret(passphraseFd, maxBytes),
      out: (line) => {
        process.stdout.write(`${line}\n`);
      },
    });
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  }
}
