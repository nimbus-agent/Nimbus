import { isRetiredConnectorVaultKey } from "../connectors/retired-connectors.ts";
import { codeUnitCompare } from "../util/code-unit-compare.ts";
import type { UnreadableVaultLedger } from "../vault/unreadable-ledger.ts";
import {
  authTargetsFor,
  classifyVaultKey,
  connectorsForVaultKeys,
  credentialRecoveryCommand,
  recoveryCommandFor,
} from "../vault/vault-key-classes.ts";
import { REGENERATE_GROUP_LABEL } from "../vault/vault-recovery-messages.ts";

// Re-exported so the size-budgeted `diagnostics-rpc.ts` imports the type and builder in one line.
export type { UnreadableVaultLedger };

/**
 * `diag.snapshot.vaultRecovery`: the Vault items this build could not read (macOS keychain items a
 * different Nimbus build stored), already sorted into the remedies `nimbus doctor` prints (M5).
 * The CLI reaches the gateway over IPC only and cannot classify keys itself, so every list doctor
 * needs is computed here. Key NAMES and publisher ids only: no value is ever read for this.
 */
export interface VaultRecoveryDiag {
  /** Owner- and reinstall-class keys, sorted. Gateway-own keys are deleted, so never here. */
  unreadableKeys: string[];
  /** The affected connectors, sorted: what the status report names. */
  connectors: string[];
  /**
   * The services whose sign-in replaces those credentials, deduplicated and sorted: a companion
   * maps to the service that owns its credential (github_actions → github, athena → aws).
   */
  authTargets: string[];
  /**
   * The exact command that stores each affected connector's credential again, deduplicated and
   * sorted: its sign-in (`nimbus connector auth <authTarget>`), or for a team-pinned key the team
   * entry's `nimbus team vault put`, or for an extension connector `nimbus extension credential
   * set` (`recoveryCommandFor`). Doctor prints these; `authTargets` stays for older CLIs.
   */
  recoveryCommands: string[];
  /** Owner keys no connector reads: `nimbus vault set <key>`. */
  reenterKeys: string[];
  /** Publishers whose extensions must be reinstalled (their I16 key is gone). */
  reinstallPublishers: string[];
  /**
   * The unreadable publisher-key items, sorted. A reinstall rewrites the items its key uses, so an
   * item still listed AFTER one is an older key the owner may delete (`nimbus vault delete`,
   * HITL-gated). Doctor sends the owner to a fresh report for that and never names these.
   */
  reinstallKeys: string[];
  /** Labels of the gateway-own key groups deleted this run (each replaced when next needed). */
  regenerated: string[];
}

export function buildVaultRecoveryDiag(
  ledger: UnreadableVaultLedger | undefined,
): VaultRecoveryDiag | undefined {
  if (ledger === undefined) return undefined;
  const ownerKeys: string[] = [];
  const reinstallKeys: string[] = [];
  const publishers = new Set<string>();
  for (const key of ledger.keys()) {
    // Ledgered on a first read: a retired connector's key asks for nothing.
    if (isRetiredConnectorVaultKey(key)) continue;
    const cls = classifyVaultKey(key);
    if (cls.kind === "owner") ownerKeys.push(key);
    if (cls.kind === "reinstall") {
      reinstallKeys.push(key);
      publishers.add(cls.publisherId);
    }
  }
  const connectors = new Set([...connectorsForVaultKeys(ownerKeys), ...ledger.connectors()]);
  const keysOf = (id: string): readonly string[] => ledger.connectorKeys(id);
  // A team entry or an extension credential is not restored by a sign-in: those connectors get
  // their own command and stay out of authTargets, and their keys out of reenterKeys.
  const ownRemedy = [...connectors].filter((id) => credentialRecoveryCommand(id, keysOf(id)));
  const covered = new Set(ownRemedy.flatMap((id) => keysOf(id)));
  const commands = new Set([...connectors].map((id) => recoveryCommandFor(id, keysOf(id))));
  return {
    unreadableKeys: [...ownerKeys, ...reinstallKeys].sort(codeUnitCompare),
    connectors: [...connectors].sort(codeUnitCompare),
    authTargets: authTargetsFor([...connectors].filter((id) => !ownRemedy.includes(id))),
    recoveryCommands: [...commands].sort(codeUnitCompare),
    reenterKeys: ownerKeys.filter(
      (key) => connectorsForVaultKeys([key]).length === 0 && !covered.has(key),
    ),
    reinstallPublishers: [...publishers].sort(codeUnitCompare),
    reinstallKeys: [...reinstallKeys].sort(codeUnitCompare),
    regenerated: ledger.regenerated().map((group) => REGENERATE_GROUP_LABEL[group]),
  };
}

/** The `diag.snapshot` part: `{ vaultRecovery }`, or nothing when the gateway has no ledger. */
export function vaultRecoverySnapshotPart(ledger: UnreadableVaultLedger | undefined): {
  vaultRecovery?: VaultRecoveryDiag;
} {
  const diag = buildVaultRecoveryDiag(ledger);
  return diag === undefined ? {} : { vaultRecovery: diag };
}
