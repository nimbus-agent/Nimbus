/**
 * User-facing wording for macOS Vault recovery (a keychain item saved by a different Nimbus
 * build). Pure: every builder takes key, service or group NAMES only, so no secret value can
 * reach a message by way of this module.
 */

export type RegenerateGroup = "policy" | "share" | "toolgen" | "federation" | "chatops" | "backup";

export const REGENERATE_GROUP_LABEL: Readonly<Record<RegenerateGroup, string>> = {
  policy: "policy signing key",
  share: "share signing key",
  toolgen: "generated-tool signing key",
  federation: "team identity key",
  chatops: "ChatOps channel salt",
  backup: "backup recovery phrase",
};

const REGENERATED_NOTICE: Readonly<Record<RegenerateGroup, string>> = {
  policy:
    "vault: the policy signing key could not be read, so Nimbus generated a new one. Policies signed with the old key must be signed again, and peers that pinned it must pin the new one.",
  share:
    "vault: the share signing key could not be read, so Nimbus generated a new one. Shares and receipts made before now carry the old public key.",
  toolgen:
    "vault: the generated-tool signing key could not be read, so Nimbus generated a new one. Saved generated tools are disabled until you save them again.",
  federation:
    "vault: the team identity key could not be read, so Nimbus generated a new one. Paired peers must pair again: nimbus team pair.",
  chatops:
    "vault: the ChatOps channel salt could not be read, so Nimbus generated a new one. Channel hashes before and after now differ.",
  backup:
    "vault: the backup recovery phrase could not be read. Your next nimbus data export shows a new phrase; backups made before need the old one.",
};

/** M3: logged once per regenerated group. */
export function regeneratedNotice(group: RegenerateGroup): string {
  return REGENERATED_NOTICE[group];
}

/** M4: a connector's `lastError` / `degradationReason`. */
export function connectorUnreadableDetail(serviceId: string): string {
  return `Nimbus cannot read this connector's saved credential: a different Nimbus build stored it (macOS keychain). Sign in again: nimbus connector auth ${serviceId}`;
}

/** M2: the once-per-boot summary. Empty parts are omitted with their sentence. */
export function unreadableBootNotice(p: {
  count: number;
  groups: readonly RegenerateGroup[];
  connectors: readonly string[];
  reenter: readonly string[];
}): string {
  const parts = [
    `vault: ${String(p.count)} saved secret(s) were stored by a different Nimbus build and this build cannot read them (macOS keychain).`,
  ];
  if (p.groups.length > 0) {
    parts.push(
      `New keys were generated for: ${p.groups.map((g) => REGENERATE_GROUP_LABEL[g]).join(", ")}.`,
    );
  }
  if (p.connectors.length > 0) parts.push(`Sign in again to: ${p.connectors.join(", ")}.`);
  if (p.reenter.length > 0) parts.push(`Re-enter: ${p.reenter.join(", ")}.`);
  parts.push("Run nimbus doctor for the commands.");
  return parts.join(" ");
}

/** M1: the error for one unreadable item. Takes the key name only. */
export function unreadableItemMessage(key: string): string {
  return `Vault read failed: the macOS keychain item "${key}" was saved by a different Nimbus build, and this build is not allowed to read it. Store it again to replace it (nimbus vault set ${key}, or the sign-in command nimbus doctor names).`;
}
