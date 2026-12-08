import { codeUnitCompare } from "../util/code-unit-compare.ts";
import {
  describeKeychainFailure,
  ERR_SEC_INTERACTION_NOT_ALLOWED,
} from "../vault/darwin-keychain-status.ts";
import type { NimbusVault, VaultProbe } from "../vault/nimbus-vault.ts";
import { VaultItemUnreadableError } from "../vault/vault-errors.ts";

/**
 * A test vault for macOS Vault recovery: a Map of readable values plus a probe script for the
 * rest. A key scripted `"unreadable"` throws `VaultItemUnreadableError` on `get` (a different
 * build stored it); `"locked"` throws the #932 locked-keychain text. `set` replaces a scripted
 * item (as the darwin vault's delete-then-add does). `delete` removes a key from both, and throws
 * the error scripted for that key, if any, before removing anything.
 */
export class ScriptedVault implements NimbusVault {
  readonly store = new Map<string, string>();
  readonly script = new Map<string, VaultProbe | Error>();
  readonly deleteErrors = new Map<string, Error>();
  readonly deleted: string[] = [];
  readonly probed: string[] = [];
  readonly sets: string[] = [];

  get(key: string): Promise<string | null> {
    const s = this.script.get(key);
    if (s === "unreadable") return Promise.reject(new VaultItemUnreadableError(key));
    if (s === "locked") {
      return Promise.reject(
        new Error(describeKeychainFailure("read", ERR_SEC_INTERACTION_NOT_ALLOWED)),
      );
    }
    return Promise.resolve(this.store.get(key) ?? null);
  }

  set(key: string, value: string): Promise<void> {
    this.sets.push(key);
    this.script.delete(key);
    this.store.set(key, value);
    return Promise.resolve();
  }

  delete(key: string): Promise<void> {
    const err = this.deleteErrors.get(key);
    if (err !== undefined) return Promise.reject(err);
    this.deleted.push(key);
    this.script.delete(key);
    this.store.delete(key);
    return Promise.resolve();
  }

  listKeys(): Promise<string[]> {
    return Promise.resolve(
      [...new Set([...this.store.keys(), ...this.script.keys()])].sort(codeUnitCompare),
    );
  }

  probeReadable(key: string): Promise<VaultProbe> {
    this.probed.push(key);
    const s = this.script.get(key);
    if (s instanceof Error) return Promise.reject(s);
    if (s !== undefined) return Promise.resolve(s);
    return Promise.resolve(this.store.has(key) ? "readable" : "absent");
  }
}
