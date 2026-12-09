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
  // An older gateway sends no authTargets: fall back to the affected connectors.
  const targets = Array.isArray(rec["authTargets"])
    ? stringList(rec, "authTargets")
    : stringList(rec, "connectors");
  const reenter = stringList(rec, "reenterKeys");
  const regenerated = stringList(rec, "regenerated");
  const publishers = stringList(rec, "reinstallPublishers");
  const publisherKeys = stringList(rec, "reinstallKeys");
  console.log(
    `[fail] Vault: ${String(unreadable.length)} saved secret(s) cannot be read by this Nimbus build (a different build stored them).`,
  );
  if (targets.length > 0) {
    const cmds = targets.map((id) => `nimbus connector auth ${id}`);
    console.log(`${INDENT}Sign in again: ${cmds.join(", ")}`);
  }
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
      // A reinstall stores the publisher's current key; an item for an older key stays until deleted.
      const cmds = publisherKeys.map((key) => `nimbus vault delete ${key}`);
      console.log(
        `${INDENT}After reinstalling, delete each publisher key still listed here (an old key no extension can use; each delete asks for approval): ${cmds.join(", ")}`,
      );
    }
  }
  return 1;
}
