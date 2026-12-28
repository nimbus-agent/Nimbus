import type { ChildProcess } from "node:child_process";
import { Writable } from "node:stream";

import type { CliPlatformPaths } from "../paths.ts";
import { hasOwnerTerminal } from "./owner-terminal.ts";
import { readSealedVaultConfig } from "./sealed-vault.ts";
import { defaultSecretInputIo } from "./secret-input.ts";

/**
 * Tells the gateway which descriptor the passphrase comes on. The number is no secret; the passphrase
 * only ever goes over that pipe, never into argv, the environment, a file or a log.
 */
export const PASSPHRASE_FD_ENV = "NIMBUS_VAULT_PASSPHRASE_FD";
export const PASSPHRASE_FD = 3;

/** Desktop app, editor, script, CI: nobody is there to type it, and nothing else may supply it. */
export const PASSPHRASE_NEEDS_TERMINAL =
  "This Nimbus asks for a passphrase. Run `nimbus start` in a terminal to unlock it.";

export type UnlockIo = {
  readonly terminal: boolean;
  /** A hidden prompt; undefined when it is cancelled. */
  readonly readHidden: (message: string) => Promise<string | undefined>;
};

export function processUnlockIo(): UnlockIo {
  return {
    terminal: hasOwnerTerminal() && process.env["CI"] !== "true",
    readHidden: defaultSecretInputIo().readHidden,
  };
}

/** Whether a gateway started for `paths` needs a passphrase. A demo keeps nothing in a store (I41). */
export function needsPassphrase(paths: Pick<CliPlatformPaths, "configDir" | "demo">): boolean {
  return paths.demo !== true && readSealedVaultConfig(paths.configDir)?.kind === "passphrase";
}

export async function askHidden(io: UnlockIo, message: string): Promise<string> {
  if (!io.terminal) throw new Error(PASSPHRASE_NEEDS_TERMINAL);
  const typed = await io.readHidden(message);
  if (typed === undefined) throw new Error("Cancelled.");
  // Pasted, most likely. No passphrase holds one, and a NUL separates the old one from the new one.
  if (/\p{Cc}/u.test(typed)) throw new Error("A passphrase cannot hold a control character.");
  return typed;
}

/**
 * The passphrase for a gateway about to be started, or undefined when it needs none. Ask only once
 * nothing is running, and before a spinner starts: both read the terminal.
 */
export async function readUnlockPassphrase(
  paths: Pick<CliPlatformPaths, "configDir" | "demo">,
  io: UnlockIo = processUnlockIo(),
): Promise<string | undefined> {
  return needsPassphrase(paths) ? await askHidden(io, "Vault passphrase") : undefined;
}

/** Asked twice, because nobody can recover a store made with a typing mistake. */
export async function readNewPassphrase(io: UnlockIo): Promise<string> {
  const first = await askHidden(io, "New vault passphrase (at least 12 characters)");
  const second = await askHidden(io, "The same passphrase again");
  if (first !== second) throw new Error("The two passphrases differ. Nothing was changed.");
  return first;
}

type PipedChild = Partial<Pick<ChildProcess, "stdio" | "once">>;

/**
 * Sends `secret` on the child's descriptor 3 and ends it. Resolves once the kernel has it, or when the
 * child died first: its own output says why, so a broken pipe here is not reported.
 */
export async function handOverSecret(child: PipedChild, secret: string): Promise<void> {
  const pipe = child.stdio?.[PASSPHRASE_FD];
  if (!(pipe instanceof Writable)) throw new Error("The passphrase could not be handed over.");
  await new Promise<void>((done) => {
    pipe.once("error", () => done());
    child.once?.("exit", () => done());
    child.once?.("error", () => done());
    pipe.end(secret, () => done());
  });
}
