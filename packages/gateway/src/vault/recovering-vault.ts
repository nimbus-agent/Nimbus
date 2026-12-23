import type { NimbusVault } from "./nimbus-vault.ts";
import type { UnreadableVaultLedger } from "./unreadable-ledger.ts";
import { VaultItemUnreadableError } from "./vault-errors.ts";
import { classifyVaultKey } from "./vault-key-classes.ts";
import { replacedNotice } from "./vault-recovery-messages.ts";

/**
 * Wraps the platform vault so a keychain item another Nimbus build owns reads as ABSENT: `get`
 * records the key in the ledger and returns `null`, and every caller's existing "not stored yet"
 * path takes over. Only `VaultItemUnreadableError` is absorbed; a locked keychain (#932) or any
 * other failure propagates unchanged, so nothing is treated as absent on a transient error.
 *
 * Holds key NAMES only: no value reaches the ledger or the log.
 */
export function createRecoveringVault(
  inner: NimbusVault,
  ledger: UnreadableVaultLedger,
  log?: { info(msg: string): void },
): NimbusVault {
  const afterWrite = (key: string, stored: boolean): void => {
    if (!ledger.has(key)) return;
    ledger.clear(key);
    if (!stored) return;
    const cls = classifyVaultKey(key);
    // M3 once per group, replace form: the new key was just stored over the unreadable one (a `get`
    // recorded it; the sweep did not delete it), so the notice says "replaced", not "deleted".
    if (cls.kind === "regenerate" && ledger.markRegenerated(cls.group)) {
      log?.info(replacedNotice(cls.group));
    }
  };
  const vault: NimbusVault = {
    get: async (key) => {
      try {
        return await inner.get(key);
      } catch (err) {
        if (!(err instanceof VaultItemUnreadableError)) throw err;
        ledger.record(key);
        return null;
      }
    },
    set: async (key, value) => {
      await inner.set(key, value);
      afterWrite(key, true);
    },
    delete: async (key) => {
      await inner.delete(key);
      afterWrite(key, false);
    },
    listKeys: (prefix) => inner.listKeys(prefix),
  };
  const probe = inner.probeReadable?.bind(inner);
  if (probe !== undefined) vault.probeReadable = (key) => probe(key);
  const holdsNothing = inner.holdsNothing?.bind(inner);
  if (holdsNothing !== undefined) vault.holdsNothing = (key) => holdsNothing(key);
  return vault;
}
