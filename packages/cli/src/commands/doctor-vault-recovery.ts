import { stripControlChars } from "../lib/strip-control-chars.ts";

/** Continuation lines line up under the text after `[fail] `. */
const INDENT = "       ";

/** The strings of `raw[field]`, control characters stripped; anything malformed is empty. */
function stringList(raw: Record<string, unknown>, field: string): string[] {
  const value = raw[field];
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string").map(stripControlChars);
}

/**
 * M5 (macOS Vault recovery): the saved secrets this Nimbus build cannot read because a different
 * build stored them, with the command that replaces each. Everything comes from the gateway's
 * `diag.snapshot.vaultRecovery` (key names and publisher ids only): the CLI cannot classify a
 * Vault key itself. Prints nothing and returns 0 when the field is absent (an older gateway, or
 * not macOS), malformed, or names no unreadable key; otherwise prints the block and returns 1.
 * Deleted gateway-own keys alone never fail doctor: there is nothing for the owner to enter, and
 * each feature makes a new key when it is next needed (the policy key on the same start).
 */
export function doctorPrintVaultRecoveryFromSnapshot(snap: { vaultRecovery?: unknown }): number {
  const raw = snap.vaultRecovery;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return 0;
  const rec = raw as Record<string, unknown>;
  const unreadable = stringList(rec, "unreadableKeys");
  if (unreadable.length === 0) return 0;
  // The gateway's exact commands; an older gateway sends authTargets, an older one still only the
  // affected connectors.
  const targets = Array.isArray(rec["authTargets"])
    ? stringList(rec, "authTargets")
    : stringList(rec, "connectors");
  const commands = Array.isArray(rec["recoveryCommands"])
    ? stringList(rec, "recoveryCommands")
    : targets.map((id) => `nimbus connector auth ${id}`);
  const reenter = stringList(rec, "reenterKeys");
  const regenerated = stringList(rec, "regenerated");
  const publishers = stringList(rec, "reinstallPublishers");
  const publisherKeys = stringList(rec, "reinstallKeys");
  console.log(
    `[fail] Vault: ${String(unreadable.length)} saved secret(s) cannot be read by this Nimbus build (a different build stored them).`,
  );
  const signIns = commands.filter((c) => c.startsWith("nimbus connector auth "));
  const stores = commands.filter((c) => !c.startsWith("nimbus connector auth "));
  if (signIns.length > 0) console.log(`${INDENT}Sign in again: ${signIns.join(", ")}`);
  if (stores.length > 0) console.log(`${INDENT}Store again: ${stores.join(", ")}`);
  if (reenter.length > 0) {
    const cmds = reenter.map((key) => `nimbus vault set ${key}`);
    console.log(`${INDENT}Re-enter: ${cmds.join(", ")}`);
  }
  if (regenerated.length > 0) {
    console.log(`${INDENT}Deleted, and replaced when next needed: ${regenerated.join(", ")}`);
  }
  if (publishers.length > 0) {
    console.log(
      `${INDENT}Reinstall the extensions from ${publishers.join(", ")}: nimbus extension remove <id>, then nimbus extension install <id> (a local install needs its original path, and --publisher-key if it was given one).`,
    );
    console.log(
      `${INDENT}Removing an extension also deletes its synced data and the credentials it was granted; decide before you remove it.`,
    );
    if (publisherKeys.length > 0) {
      // Named as status, never as commands: a reinstall rewrites the items it still uses, and
      // deleting those would disable the extension. Only a report run AFTER it may be acted on.
      console.log(`${INDENT}Publisher keys this build cannot read: ${publisherKeys.join(", ")}`);
      console.log(
        `${INDENT}After reinstalling, run nimbus doctor again. A publisher key that report still lists is an older key no extension can use: remove it with nimbus vault delete <key> (asks for approval).`,
      );
    }
  }
  return 1;
}
