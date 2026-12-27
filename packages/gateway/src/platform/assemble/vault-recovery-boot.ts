import type { Database } from "bun:sqlite";

import {
  loadNimbusConnectorsFromConfigDir,
  type TeamCredentialConnector,
} from "../../config/nimbus-toml-connectors.ts";
import { transitionHealth } from "../../connectors/health.ts";
import { isRetiredConnectorVaultKey } from "../../connectors/retired-connectors.ts";
import {
  CredentialUnreadableError,
  probeConnectorConfigured,
  unauthenticatedHealthEvent,
} from "../../sync/configured-probe.ts";
import type { SyncContext } from "../../sync/types.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import { createNimbusVault } from "../../vault/factory.ts";
import type { NimbusVault, VaultProbe } from "../../vault/nimbus-vault.ts";
import { createRecoveringVault } from "../../vault/recovering-vault.ts";
import {
  createUnreadableLedger,
  type RegenerateGroup,
  type UnreadableVaultLedger,
} from "../../vault/unreadable-ledger.ts";
import { classifyVaultKey, connectorsForVaultKeys } from "../../vault/vault-key-classes.ts";
import { regeneratedNotice, unreadableBootNotice } from "../../vault/vault-recovery-messages.ts";
import type { PlatformPaths } from "../paths.ts";

/**
 * The platform vault (or the caller's), wrapped so an item another Nimbus build owns reads as
 * absent, plus the run's ledger of such keys. A demo root still gets its in-process vault (I41).
 */
export async function createBootVault(
  paths: PlatformPaths,
  customVault: NimbusVault | undefined,
  log: { info(msg: string): void },
): Promise<{ vault: NimbusVault; vaultLedger: UnreadableVaultLedger }> {
  const vaultLedger = createUnreadableLedger();
  const inner = customVault ?? (await createNimbusVault(paths));
  return { vault: createRecoveringVault(inner, vaultLedger, log), vaultLedger };
}

export interface VaultRecoverySweepDeps {
  vault: NimbusVault;
  vaultLedger: UnreadableVaultLedger;
  db: Database;
  logger: { info(msg: string): void; warn(msg: string): void };
  /** For the `[connectors.<id>]` credential pins; omitted, every connector reads personal. */
  paths?: Pick<PlatformPaths, "configDir">;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Phase 1: every unreadable key, sorted, or `null` to stop the sweep. Ephemeral keys are skipped
 * (the toolgen credential sweep deletes them), and so are a retired connector's. The first `locked` stops with no log and nothing
 * changed: the first real read then fails fast with the #932 text. A throw (any status that is
 * not "interaction blocked") warns once and changes nothing.
 *
 * Stated bound: only keys `listKeys()` names (on macOS, `.keyindex.json`) are probed. An item that
 * is in the keychain but missing from the index is not swept: it is ledgered on its first `get`,
 * and a gateway-own key is regenerated with M3 when it is set (`createRecoveringVault`).
 */
async function probeUnreadableKeys(
  vault: NimbusVault,
  probe: (key: string) => Promise<VaultProbe>,
  logger: VaultRecoverySweepDeps["logger"],
): Promise<string[] | null> {
  const unreadable: string[] = [];
  try {
    for (const key of [...(await vault.listKeys())].sort(codeUnitCompare)) {
      // A retired connector's key is never asked for again.
      if (classifyVaultKey(key).kind === "ephemeral" || isRetiredConnectorVaultKey(key)) continue;
      const result = await probe(key);
      if (result === "locked") return null;
      if (result === "unreadable") unreadable.push(key);
    }
  } catch (err) {
    logger.warn(
      `vault: could not check the saved secrets for ones a different Nimbus build stored; nothing was changed: ${errorText(err)}`,
    );
    return null;
  }
  return unreadable;
}

/**
 * M3 for each group whose items are really gone (M3 says "deleted"; only the policy key is made
 * again on this start); `markRegenerated` keeps it once per group.
 */
function announceRegenerated(
  groups: Iterable<RegenerateGroup>,
  d: Pick<VaultRecoverySweepDeps, "vaultLedger" | "logger">,
): void {
  for (const group of groups) {
    if (d.vaultLedger.markRegenerated(group)) d.logger.info(regeneratedNotice(group));
  }
}

/**
 * Phase 2: delete each unreadable gateway-own (`regenerate`-class) key through `vault.delete`,
 * the I64-guarded path, so a keychain that locked since phase 1 refuses before deleting. The
 * feature's own `ensure*` then generates a new key when it is next needed: the policy key later
 * in this boot (`ensureAnchorKeypair`), the others on first use. Returns the groups removed, in
 * order, or `null` when a delete failed: the groups already removed are announced (their items
 * are gone, so the next boot would never see them), the failure is warned, and phase 3 is
 * skipped on purpose — an M2 over a half-finished sweep would name groups not removed.
 */
async function removeUnreadableGatewayKeys(
  keys: readonly string[],
  d: VaultRecoverySweepDeps,
): Promise<Set<RegenerateGroup> | null> {
  const deletedGroups = new Set<RegenerateGroup>();
  for (const key of keys) {
    const cls = classifyVaultKey(key);
    if (cls.kind !== "regenerate") continue;
    try {
      await d.vault.delete(key);
    } catch (err) {
      announceRegenerated(deletedGroups, d);
      d.logger.warn(
        `vault: could not remove the unreadable keychain item "${key}"; the recovery sweep stopped and runs again at the next start: ${errorText(err)}`,
      );
      return null;
    }
    deletedGroups.add(cls.group);
  }
  announceRegenerated(deletedGroups, d);
  return deletedGroups;
}

/** The `[connectors.<id>]` credential pin, read the way the scheduler's context reads it. */
function credentialPinFor(
  d: Pick<VaultRecoverySweepDeps, "paths" | "logger">,
): SyncContext["credentialFor"] {
  const personal = { credential: "personal" as const };
  if (d.paths === undefined) return () => personal;
  try {
    const pins = loadNimbusConnectorsFromConfigDir(d.paths.configDir);
    return (service) => pins.get(service as TeamCredentialConnector) ?? personal;
  } catch (err) {
    // The connectors config reloads (and reports) later in boot; here every pin reads personal.
    d.logger.warn(`vault: could not read the connector credential pins: ${errorText(err)}`);
    return () => personal;
  }
}

/**
 * The connectors to park: each one an unreadable owner key names (`connectorsForVaultKeys`),
 * kept only when the scheduler's own rule (`probeConnectorConfigured`) finds it unconfigured
 * BECAUSE of a ledgered key. A connector configured another way (a readable shared OAuth key, an
 * AWS profile, a team credential pin) is left alone, as its next sync would leave it. The rule
 * reads the Vault only: no network, no spawned process. Stated bound: no extension run grant is
 * consulted here (the scheduler passes one), so a bound legacy id is judged by its manifest keys.
 */
async function unreadableConnectors(
  ownerKeys: readonly string[],
  d: VaultRecoverySweepDeps,
): Promise<Map<string, CredentialUnreadableError>> {
  const ctx = { vault: d.vault, vaultLedger: d.vaultLedger, credentialFor: credentialPinFor(d) };
  const out = new Map<string, CredentialUnreadableError>();
  for (const id of connectorsForVaultKeys(ownerKeys)) {
    try {
      await probeConnectorConfigured(ctx, id);
    } catch (err) {
      if (err instanceof CredentialUnreadableError) out.set(id, err);
      else d.logger.warn(`vault: could not check connector ${id}: ${errorText(err)}`);
    }
  }
  return out;
}

/**
 * Phase 3: ledger each owner-entered and publisher key (never deleted: each stays until the owner
 * stores a new value or reinstalls), mark the connectors that are unconfigured because of them
 * `unauthenticated` with M4, and log one M2.
 */
async function recordAndAnnounce(
  unreadable: readonly string[],
  groups: ReadonlySet<RegenerateGroup>,
  d: VaultRecoverySweepDeps,
): Promise<void> {
  const ownerKeys: string[] = [];
  const reenter: string[] = [];
  const publishers = new Set<string>();
  for (const key of unreadable) {
    const cls = classifyVaultKey(key);
    if (cls.kind === "reinstall") publishers.add(cls.publisherId);
    if (cls.kind !== "owner" && cls.kind !== "reinstall") continue;
    d.vaultLedger.record(key);
    if (cls.kind !== "owner") continue;
    ownerKeys.push(key);
    if (connectorsForVaultKeys([key]).length === 0) reenter.push(key);
  }
  const parked = await unreadableConnectors(ownerKeys, d);
  try {
    for (const [id, err] of parked) transitionHealth(d.db, id, unauthenticatedHealthEvent(err));
  } catch (err) {
    // A health write failed: boot goes on, the keys stay ledgered, and M2 below still names them.
    d.logger.warn(`vault: could not mark the affected connectors: ${errorText(err)}`);
  }
  // M2 names every connector whose sign-in replaces an unreadable key, as doctor does, even one
  // left healthy above because it is configured another way: the key itself still needs it.
  d.logger.warn(
    unreadableBootNotice({
      count: unreadable.length,
      groups: [...groups],
      connectors: connectorsForVaultKeys(ownerKeys),
      reenter,
      reinstallPublishers: [...publishers].sort(codeUnitCompare),
    }),
  );
}

/**
 * Boot sweep for keychain items a different Nimbus build stored (macOS only: it needs
 * `probeReadable`). Three phases in order — probe, remove gateway-own keys, record and announce —
 * and nothing is deleted on a locked keychain or after an error. Never throws.
 */
export async function sweepUnreadableVaultKeysOrWarn(d: VaultRecoverySweepDeps): Promise<void> {
  const probe = d.vault.probeReadable?.bind(d.vault);
  if (probe === undefined) return;
  const unreadable = await probeUnreadableKeys(d.vault, probe, d.logger);
  if (unreadable === null || unreadable.length === 0) return;
  const groups = await removeUnreadableGatewayKeys(unreadable, d);
  if (groups === null) return;
  await recordAndAnnounce(unreadable, groups, d);
}
