/**
 * The decisions behind the macOS keychain's delete and refusal paths, over injected primitives.
 *
 * `darwin.ts` `dlopen`s Security.framework at import time, so it only loads on macOS. The
 * decisions live here instead, pure and platform-agnostic, so they are tested on every OS with
 * fake primitives; `darwin.ts` only binds the real FFI calls (`DARWIN_KEYCHAIN_PRIMITIVES`).
 *
 * I64: a Vault item is deleted only after its keychain and the default keychain are checked
 * unlocked (point-in-time checks, so a lock right after them is a stated bound). The OS does not enforce it:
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
  /** A data find whose bytes are freed natively at once: only its `OSStatus` comes back. */
  dataReadStatus(key: string): number;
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
 * Why a data read of `key` was refused with `status`: `"foreign"` only when one observation shows
 * it (a different Nimbus build owns the item), otherwise `"locked"` (fails closed).
 *
 * `status` was read BEFORE the unlock state, so a keychain that unlocked in between would turn a
 * lock refusal into "foreign", and the boot sweep would delete a good item. So the item is read
 * again once its keychain is known unlocked, and the state is checked once more after that read:
 * only a refusal bracketed by two unlocked observations is foreign. A re-read that now succeeds
 * is `"locked"` too: the earlier refusal was the lock, and the caller's next read will see it.
 */
export function resolveKeychainRefusal(
  p: Pick<
    KeychainPrimitives,
    "findItemRef" | "dataReadStatus" | "itemKeychainUnlocked" | "release"
  >,
  key: string,
  status: number,
): "locked" | "foreign" {
  const found = p.findItemRef(key);
  if (found.itemRef === 0n) return "locked";
  try {
    if (found.status !== ERR_SEC_SUCCESS) return "locked";
    if (classifyKeychainRefusal(status, p.itemKeychainUnlocked(found.itemRef)) !== "foreign") {
      return "locked";
    }
    const again = p.dataReadStatus(key);
    return classifyKeychainRefusal(again, p.itemKeychainUnlocked(found.itemRef)) ?? "locked";
  } finally {
    p.release(found.itemRef);
  }
}
