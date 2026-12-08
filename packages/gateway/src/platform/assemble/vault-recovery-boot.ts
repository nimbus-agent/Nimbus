import type { Database } from "bun:sqlite";

import { transitionHealth } from "../../connectors/health.ts";
import { createNimbusVault } from "../../vault/factory.ts";
import type { NimbusVault, VaultProbe } from "../../vault/nimbus-vault.ts";
import { createRecoveringVault } from "../../vault/recovering-vault.ts";
import {
  createUnreadableLedger,
  type RegenerateGroup,
  type UnreadableVaultLedger,
} from "../../vault/unreadable-ledger.ts";
import { classifyVaultKey, connectorsForVaultKeys } from "../../vault/vault-key-classes.ts";
import {
  connectorUnreadableDetail,
  regeneratedNotice,
  unreadableBootNotice,
} from "../../vault/vault-recovery-messages.ts";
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
  ledger: UnreadableVaultLedger;
  db: Database;
  logger: { info(msg: string): void; warn(msg: string): void };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Phase 1: every unreadable key, sorted, or `null` to stop the sweep. Ephemeral keys are skipped
 * (the toolgen credential sweep deletes them). The first `locked` stops with no log and nothing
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
    for (const key of [...(await vault.listKeys())].sort()) {
      if (classifyVaultKey(key).kind === "ephemeral") continue;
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

/** M3 for each group whose items are really gone; `markRegenerated` keeps it once per group. */
function announceRegenerated(
  groups: Iterable<RegenerateGroup>,
  d: Pick<VaultRecoverySweepDeps, "ledger" | "logger">,
): void {
  for (const group of groups) {
    if (d.ledger.markRegenerated(group)) d.logger.info(regeneratedNotice(group));
  }
}

/**
 * Phase 2: delete each unreadable gateway-own (`regenerate`-class) key through `vault.delete`,
 * the I64-guarded path, so a keychain that locked since phase 1 refuses before deleting. The
 * feature's own `ensure*` then generates a new key on first use. Returns the groups removed, in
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

/**
 * Phase 3: ledger each owner-entered key (never deleted: it stays until the owner stores a new
 * value), mark the affected connectors `unauthenticated` with M4, and log one M2.
 */
function recordAndAnnounce(
  unreadable: readonly string[],
  groups: ReadonlySet<RegenerateGroup>,
  d: VaultRecoverySweepDeps,
): void {
  const ownerKeys: string[] = [];
  const reenter: string[] = [];
  for (const key of unreadable) {
    const kind = classifyVaultKey(key).kind;
    if (kind !== "owner" && kind !== "reinstall") continue;
    d.ledger.record(key);
    if (kind === "owner") ownerKeys.push(key);
    if (connectorsForVaultKeys([key]).length === 0) reenter.push(key);
  }
  const connectors = connectorsForVaultKeys(ownerKeys);
  try {
    for (const id of connectors) {
      transitionHealth(d.db, id, {
        type: "unauthenticated",
        detail: connectorUnreadableDetail(id),
      });
    }
  } catch (err) {
    // A health write failed: boot goes on, the keys stay ledgered, and M2 below still names them.
    d.logger.warn(`vault: could not mark the affected connectors: ${errorText(err)}`);
  }
  if (unreadable.length > 0) {
    d.logger.warn(
      unreadableBootNotice({ count: unreadable.length, groups: [...groups], connectors, reenter }),
    );
  }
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
  recordAndAnnounce(unreadable, groups, d);
}
