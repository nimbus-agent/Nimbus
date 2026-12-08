/**
 * The decisions behind the macOS keychain's delete and refusal paths, over injected primitives.
 *
 * `darwin.ts` `dlopen`s Security.framework at import time, so it only loads on macOS. The
 * decisions live here instead, pure and platform-agnostic, so they are tested on every OS with
 * fake primitives; `darwin.ts` only binds the real FFI calls (`DARWIN_KEYCHAIN_PRIMITIVES`).
 *
 * I64: a Vault item is never deleted while its keychain is locked. The OS does not enforce it:
 * an attributes-only find plus `SecKeychainItemDelete` succeeds on a LOCKED keychain (probe 4g),
 * so `set()`'s delete-then-add would destroy the secret and then fail the add.
 */
import {
  classifyKeychainRefusal,
  describeKeychainFailure,
  ERR_SEC_INTERACTION_NOT_ALLOWED,
  ERR_SEC_ITEM_NOT_FOUND,
  ERR_SEC_SUCCESS,
  type KeychainOp,
} from "./darwin-keychain-status.ts";

/** The keychain calls the decisions need. None of them ever returns a secret value. */
export interface KeychainPrimitives {
  /** Attributes-only find (null length and data): a status and an item ref, never the secret. */
  findItemRef(key: string): { status: number; itemRef: bigint };
  /** `true` only when the item's own keychain reports its unlock bit; `undefined` when unknown. */
  itemKeychainUnlocked(itemRef: bigint): boolean | undefined;
  /** The same for the DEFAULT keychain, where `set()` adds the new value; `undefined` when unknown. */
  defaultKeychainUnlocked(): boolean | undefined;
  /** `SecKeychainItemDelete`; returns its `OSStatus`. */
  deleteItem(itemRef: bigint): number;
  /** Releases an item ref; a no-op on `0n`. */
  release(itemRef: bigint): void;
}

/**
 * Delete `key`'s keychain item, but only once BOTH its own keychain and the default keychain (the
 * one `set()` adds the replacement to) are known to be unlocked (I64). Otherwise `set()` could
 * delete the old value and then fail the add, losing the secret.
 *
 * `op` is the caller's operation: `set()` deletes first, so its refusal reads "store failed".
 * An unknown lock state is refused like a locked one. A non-zero ref is released exactly once.
 */
export function deleteKeychainItemGuarded(
  p: KeychainPrimitives,
  key: string,
  op: KeychainOp,
): void {
  const { status, itemRef } = p.findItemRef(key);
  if (status === ERR_SEC_ITEM_NOT_FOUND) {
    if (itemRef !== 0n) p.release(itemRef);
    return;
  }
  if (status !== ERR_SEC_SUCCESS) {
    if (itemRef !== 0n) p.release(itemRef);
    throw new Error(describeKeychainFailure(op, status));
  }
  try {
    if (p.itemKeychainUnlocked(itemRef) !== true) {
      throw new Error(describeKeychainFailure(op, ERR_SEC_INTERACTION_NOT_ALLOWED));
    }
    if (p.defaultKeychainUnlocked() !== true) {
      throw new Error(describeKeychainFailure(op, ERR_SEC_INTERACTION_NOT_ALLOWED));
    }
    const delStatus = p.deleteItem(itemRef);
    if (delStatus !== ERR_SEC_SUCCESS) {
      throw new Error(describeKeychainFailure(op, delStatus));
    }
  } finally {
    p.release(itemRef);
  }
}

/**
 * Why a data read of `key` was refused with `status`: `"foreign"` when the item exists and its
 * keychain is known unlocked (a different Nimbus build owns it), otherwise `"locked"` (fails
 * closed). Uses an attributes-only lookup, so no secret is read.
 */
export function resolveKeychainRefusal(
  p: Pick<KeychainPrimitives, "findItemRef" | "itemKeychainUnlocked" | "release">,
  key: string,
  status: number,
): "locked" | "foreign" {
  const found = p.findItemRef(key);
  if (found.itemRef === 0n) return "locked";
  try {
    if (found.status !== ERR_SEC_SUCCESS) return "locked";
    return classifyKeychainRefusal(status, p.itemKeychainUnlocked(found.itemRef)) ?? "locked";
  } finally {
    p.release(found.itemRef);
  }
}
