import { resolve } from "node:path";

import { readSealedVaultConfig } from "../lib/sealed-vault.ts";
import { runVaultSetup, type VaultSetupRun } from "../lib/vault-setup-spawn.ts";
import {
  askHidden,
  processUnlockIo,
  readNewPassphrase,
  type UnlockIo,
} from "../lib/vault-unlock.ts";
import { getCliBasePaths, requireProfilePaths } from "../paths.ts";

const USE_USAGE = `Usage: nimbus vault use sealed-file (--key-file <path> [--systemd-credential] | --passphrase) [--start-empty]

Keeps credentials in one encrypted file instead of the system keyring (Linux only).
  --key-file <path>       The machine's key: 32 random bytes in base64, readable by you alone.
                          Make one with: (umask 077; head -c 32 /dev/urandom | base64 > <path>)
  --systemd-credential    Read the key from systemd (credential nimbus-vault-key) at every start.
  --passphrase            Ask for a passphrase in the terminal at every start instead.
  --start-empty           Go on although the system keyring may hold credentials.`;

const CHANGE_USAGE = `Usage: nimbus vault change-key [--new-key-file <path>] [--key-file <old path>]

Changes what opens the sealed vault. Stop the gateway first.
  With a passphrase       No options: it asks for the old one, then the new one twice.
  With a key file         --new-key-file <path>
  With systemd            --key-file <old path> --new-key-file <path>`;

export type VaultUseDeps = {
  readonly run: VaultSetupRun;
  readonly io: UnlockIo;
  readonly demo: boolean;
  readonly platform: NodeJS.Platform;
  /** Whether nimbus.toml says the sealed vault opens with a passphrase. */
  readonly opensWithPassphrase: () => boolean;
};

function defaultDeps(): VaultUseDeps {
  return {
    run: runVaultSetup,
    io: processUnlockIo(),
    demo: getCliBasePaths().demo === true,
    platform: process.platform,
    opensWithPassphrase: () =>
      readSealedVaultConfig(requireProfilePaths().configDir)?.kind === "passphrase",
  };
}

/**
 * The options in `args`, each path made absolute because the role runs in another folder. Anything
 * unknown, repeated or without its value is a usage error.
 */
function parseOptions(
  args: readonly string[],
  usage: string,
  paths: readonly string[],
  flags: readonly string[],
): { roleArgs: string[]; given: ReadonlySet<string> } {
  const roleArgs: string[] = [];
  const given = new Set<string>();
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] ?? "";
    const isPath = paths.includes(a);
    const value = args[i + 1];
    if (given.has(a) || !(isPath ? value !== undefined : flags.includes(a))) throw new Error(usage);
    given.add(a);
    roleArgs.push(a);
    if (isPath) {
      roleArgs.push(resolve(value ?? ""));
      i += 1;
    }
  }
  return { roleArgs, given };
}

/** The role refuses these too; here it is before anything is asked, and before a demo reads `[vault]`. */
function assertUsableHere(deps: VaultUseDeps): void {
  if (deps.platform !== "linux") throw new Error("The sealed vault is for Linux only.");
  if (deps.demo) {
    throw new Error("The demo keeps its credentials in memory; it cannot use a sealed vault.");
  }
}

export function vaultUseRoleArgs(args: readonly string[]): {
  roleArgs: string[];
  passphrase: boolean;
} {
  const [backend, ...rest] = args;
  if (backend !== "sealed-file") throw new Error(USE_USAGE);
  const { roleArgs, given } = parseOptions(
    rest,
    USE_USAGE,
    ["--key-file"],
    ["--systemd-credential", "--passphrase", "--start-empty"],
  );
  const passphrase = given.has("--passphrase");
  if (passphrase === given.has("--key-file")) throw new Error(USE_USAGE);
  if (passphrase && given.has("--systemd-credential")) throw new Error(USE_USAGE);
  return { roleArgs, passphrase };
}

export async function runVaultUse(
  args: readonly string[],
  deps: VaultUseDeps = defaultDeps(),
): Promise<void> {
  const { roleArgs, passphrase } = vaultUseRoleArgs(args);
  assertUsableHere(deps);
  const secret = passphrase ? await readNewPassphrase(deps.io) : undefined;
  process.exitCode = await deps.run(["create", ...roleArgs], secret);
}

export async function runVaultChangeKey(
  args: readonly string[],
  deps: VaultUseDeps = defaultDeps(),
): Promise<void> {
  const { roleArgs } = parseOptions(args, CHANGE_USAGE, ["--key-file", "--new-key-file"], []);
  assertUsableHere(deps);
  let secret: string | undefined;
  if (deps.opensWithPassphrase()) {
    if (roleArgs.length > 0) throw new Error(CHANGE_USAGE);
    const old = await askHidden(deps.io, "Current vault passphrase");
    // One NUL between them: no passphrase can hold it, and nothing has to parse the text.
    secret = `${old}\0${await readNewPassphrase(deps.io)}`;
  } else if (roleArgs.length === 0) throw new Error(CHANGE_USAGE);
  process.exitCode = await deps.run(["change-key", ...roleArgs], secret);
}
