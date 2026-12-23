import { connect } from "node:net";
import { LinuxSecretToolVault } from "../vault/linux.ts";
import { parseVaultSetupArgs, setUpSealedVault } from "../vault/sealed-file/vault-setup.ts";
import { ensurePlatformDirectories } from "./dirs.ts";
import { linuxKeyringState } from "./index.ts";
import { createLinuxPaths } from "./paths.ts";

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

/**
 * The `__nimbus-vault-setup` role of the gateway executable, run by `nimbus vault use sealed-file`:
 * the CLI never writes a credential store itself, so the gateway stays the only Vault writer.
 */
export async function runVaultSetupRole(args: readonly string[]): Promise<void> {
  try {
    const parsed = parseVaultSetupArgs(args);
    const paths = createLinuxPaths();
    if (process.platform === "linux" && paths.demo !== true) await ensurePlatformDirectories(paths);
    await setUpSealedVault(parsed, {
      paths,
      platform: process.platform,
      gatewayAnswers: () => socketAnswers(paths.socketPath),
      keyringState: linuxKeyringState,
      keyringKeys: () => new LinuxSecretToolVault().listKeysOrNull(),
      out: (line) => {
        process.stdout.write(`${line}\n`);
      },
    });
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  }
}
