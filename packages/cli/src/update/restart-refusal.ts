import { updateRestartRefusal } from "../lib/sealed-vault.ts";
import { runVaultSetup, type VaultSetupRun } from "../lib/vault-setup-spawn.ts";
import {
  needsPassphrase,
  PASSPHRASE_NEEDS_TERMINAL,
  processUnlockIo,
  type UnlockIo,
} from "../lib/vault-unlock.ts";
import type { CliPlatformPaths } from "../paths.ts";

const TRIES = 3;

/**
 * Why `nimbus update` must leave the running gateway alone, or null. With a passphrase vault it asks
 * for the passphrase and has the gateway executable check it BEFORE anything stops: an update that
 * then could not unlock the store would leave Nimbus down. Nothing is kept; the installed version asks
 * for itself.
 */
export async function restartRefusal(
  paths: Pick<CliPlatformPaths, "configDir" | "demo">,
  io: UnlockIo = processUnlockIo(),
  run: VaultSetupRun = runVaultSetup,
): Promise<string | null> {
  if (paths.demo === true) return null;
  const refusal = updateRestartRefusal(paths.configDir);
  if (refusal !== null || !needsPassphrase(paths)) return refusal;
  if (!io.terminal) {
    return `${PASSPHRASE_NEEDS_TERMINAL.split(".")[0] ?? ""}. Run \`nimbus update\` in a terminal.`;
  }
  for (let i = 0; i < TRIES; i += 1) {
    const typed = await io.readHidden(
      "Vault passphrase (checked now; the new version asks again when it starts)",
    );
    if (typed === undefined) return "Cancelled.";
    if ((await run(["check"], typed)) === 0) return null;
  }
  return "The passphrase was not right.";
}
