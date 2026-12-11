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

/**
 * M3 says what is true when it is logged: the old item was DELETED. Only the policy key is
 * generated again on the same start (`ensureAnchorKeypair` runs at every boot); every other
 * feature makes its new key when it is next used (a share, a saved tool, `[federation]`, ChatOps,
 * the next export).
 */
const REGENERATED_NOTICE: Readonly<Record<RegenerateGroup, string>> = {
  policy:
    "vault: the policy signing key could not be read, so Nimbus deleted it and generates a new one at this start. Policies signed with the old key must be signed again, and peers that pinned it must pin the new one.",
  share:
    "vault: the share signing key could not be read, so Nimbus deleted it; a new one is generated when it is next needed. Shares and receipts made before now carry the old public key.",
  toolgen:
    "vault: the generated-tool signing key could not be read, so Nimbus deleted it; a new one is generated when it is next needed. Saved generated tools are disabled until you save them again.",
  federation:
    "vault: the team identity key could not be read, so Nimbus deleted it; a new one is generated when it is next needed. Paired peers must pair again: nimbus team pair.",
  chatops:
    "vault: the ChatOps channel salt could not be read, so Nimbus deleted it; a new one is generated when it is next needed. Channel hashes before and after now differ.",
  backup:
    "vault: the backup recovery phrase could not be read, so Nimbus deleted it. Your next nimbus data export shows a new phrase; backups made before need the old one.",
};

/** M3: logged once per deleted group (the boot sweep). */
export function regeneratedNotice(group: RegenerateGroup): string {
  return REGENERATED_NOTICE[group];
}

/**
 * M3, replace form: logged by the recovering vault when a feature's `ensure*` stores a new key
 * over one a `get` found unreadable (an item the sweep did not see). At that moment the new key
 * exists, so it says "replaced"; each consequence sentence is the same as in the deleted form.
 */
const REPLACED_NOTICE: Readonly<Record<RegenerateGroup, string>> = {
  policy:
    "vault: the policy signing key could not be read, so Nimbus replaced it with a new one. Policies signed with the old key must be signed again, and peers that pinned it must pin the new one.",
  share:
    "vault: the share signing key could not be read, so Nimbus replaced it with a new one. Shares and receipts made before now carry the old public key.",
  toolgen:
    "vault: the generated-tool signing key could not be read, so Nimbus replaced it with a new one. Saved generated tools are disabled until you save them again.",
  federation:
    "vault: the team identity key could not be read, so Nimbus replaced it with a new one. Paired peers must pair again: nimbus team pair.",
  chatops:
    "vault: the ChatOps channel salt could not be read, so Nimbus replaced it with a new one. Channel hashes before and after now differ.",
  backup:
    "vault: the backup recovery phrase could not be read, so Nimbus replaced it with a new one. Backups made before need the old one.",
};

/** M3, replace form: once per group, when the new key is stored over an unreadable one. */
export function replacedNotice(group: RegenerateGroup): string {
  return REPLACED_NOTICE[group];
}

/** The fixed lead of every M4 text, so a health row can be told apart from an ordinary 401. */
const M4_LEAD =
  "Nimbus cannot read this connector's saved credential: a different Nimbus build stored it (macOS keychain).";

/**
 * M4: a connector's `lastError` / `degradationReason`. `authTarget` is the service whose sign-in
 * replaces the credential (`authTargetFor`), which for a companion is not the connector itself.
 * `command`, when given, is a remedy other than that sign-in (`credentialRecoveryCommand`: a team
 * entry or an extension credential).
 */
export function connectorUnreadableDetail(authTarget: string, command?: string): string {
  return command === undefined
    ? `${M4_LEAD} Sign in again: nimbus connector auth ${authTarget}`
    : `${M4_LEAD} Store it again: ${command}`;
}

/** Whether a health row's `lastError` is an M4 text (an unreadable credential, not a 401). */
export function isConnectorUnreadableDetail(lastError: string | undefined | null): boolean {
  return lastError?.startsWith(M4_LEAD) === true;
}

/** M2 (and, spelled out in the CLI, M5): the gateway-own groups whose items were deleted. */
const DELETED_GROUPS_LEAD = "Deleted, and replaced when next needed:";

/**
 * M2: the once-per-boot summary. Empty parts are omitted with their sentence. `reinstallPublishers`
 * names the publishers whose I16 key is unreadable: their remedy is a reinstall, as in doctor's
 * M5, never re-entry.
 */
export function unreadableBootNotice(p: {
  count: number;
  groups: readonly RegenerateGroup[];
  connectors: readonly string[];
  reenter: readonly string[];
  reinstallPublishers: readonly string[];
}): string {
  const parts = [
    `vault: ${String(p.count)} saved secret(s) were stored by a different Nimbus build and this build cannot read them (macOS keychain).`,
  ];
  if (p.groups.length > 0) {
    parts.push(
      `${DELETED_GROUPS_LEAD} ${p.groups.map((g) => REGENERATE_GROUP_LABEL[g]).join(", ")}.`,
    );
  }
  if (p.connectors.length > 0) parts.push(`Sign in again to: ${p.connectors.join(", ")}.`);
  if (p.reenter.length > 0) parts.push(`Re-enter: ${p.reenter.join(", ")}.`);
  if (p.reinstallPublishers.length > 0) {
    parts.push(`Reinstall the extensions from: ${p.reinstallPublishers.join(", ")}.`);
  }
  parts.push("Run nimbus doctor for the commands.");
  return parts.join(" ");
}

/** M1: the error for one unreadable item. Takes the key name only. */
export function unreadableItemMessage(key: string): string {
  return `Vault read failed: the macOS keychain item "${key}" was saved by a different Nimbus build, and this build is not allowed to read it. Store it again to replace it (nimbus vault set ${key}, or the sign-in command nimbus doctor names).`;
}
