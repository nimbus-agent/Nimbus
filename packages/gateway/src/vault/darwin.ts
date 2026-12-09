import { dlopen, FFIType, ptr, toArrayBuffer } from "bun:ffi";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { PlatformPaths } from "../platform/paths.ts";
import {
  deleteKeychainItemGuarded,
  type KeychainPrimitives,
  resolveKeychainRefusal,
} from "./darwin-keychain-ops.ts";
import {
  describeKeychainFailure,
  ERR_SEC_ITEM_NOT_FOUND,
  ERR_SEC_SUCCESS,
  isInteractionBlockedStatus,
  type KeychainOp,
} from "./darwin-keychain-status.ts";
import { addressAsPointer } from "./ffi-ptr.ts";
import { compareVaultKeysAlphabetically, validateVaultKeyOrThrow } from "./key-format.ts";
import type { NimbusVault, VaultProbe } from "./nimbus-vault.ts";
import { VaultItemUnreadableError } from "./vault-errors.ts";

const SERVICE = "dev.nimbus";

/**
 * Absolute location of Security.framework.
 *
 * Deliberately a literal and NOT built with `path.join()`: this is a fixed macOS
 * system identifier passed to `dlopen`, not a filesystem path assembled from
 * parts. `join()` would rewrite the separators on a non-macOS host and corrupt
 * it. Exported so the darwin-only test can reuse it instead of duplicating the
 * string.
 */
export const SECURITY_FRAMEWORK_PATH = "/System/Library/Frameworks/Security.framework/Security";

const security = dlopen(SECURITY_FRAMEWORK_PATH, {
  /**
   * Turns the keychain's GUI authorization dialog OFF for this process.
   *
   * `Boolean` in Apple's headers is a 1-byte `unsigned char`, so `u8` (0/1) is
   * declared rather than a bool whose FFI width would be less obvious.
   */
  SecKeychainSetUserInteractionAllowed: {
    args: [FFIType.u8],
    returns: FFIType.int32_t,
  },
  SecKeychainAddGenericPassword: {
    args: [
      FFIType.pointer,
      FFIType.uint32_t,
      FFIType.pointer,
      FFIType.uint32_t,
      FFIType.pointer,
      FFIType.uint32_t,
      FFIType.pointer,
      FFIType.pointer,
    ],
    returns: FFIType.int32_t,
  },
  SecKeychainFindGenericPassword: {
    args: [
      FFIType.pointer,
      FFIType.uint32_t,
      FFIType.pointer,
      FFIType.uint32_t,
      FFIType.pointer,
      FFIType.pointer,
      FFIType.pointer,
      FFIType.pointer,
    ],
    returns: FFIType.int32_t,
  },
  SecKeychainItemDelete: {
    args: [FFIType.pointer],
    returns: FFIType.int32_t,
  },
  SecKeychainItemFreeContent: {
    args: [FFIType.pointer, FFIType.pointer],
    returns: FFIType.int32_t,
  },
  /** The keychain an item lives in; the copied ref must be `CFRelease`d. */
  SecKeychainItemCopyKeychain: {
    args: [FFIType.pointer, FFIType.pointer],
    returns: FFIType.int32_t,
  },
  /** The default keychain, where an add with a null keychain lands; the copy must be released. */
  SecKeychainCopyDefault: {
    args: [FFIType.pointer],
    returns: FFIType.int32_t,
  },
  /** A keychain's status bits (`SecKeychainStatus`, a UInt32). */
  SecKeychainGetStatus: {
    args: [FFIType.pointer, FFIType.pointer],
    returns: FFIType.int32_t,
  },
});

const coreFoundation = dlopen(
  "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation",
  {
    CFRelease: {
      args: [FFIType.pointer],
      returns: FFIType.void,
    },
  },
);

/**
 * Refuse the keychain UI for the whole gateway process.
 *
 * WHY THIS IS LOAD-BEARING. `SecKeychainAddGenericPassword` against a locked
 * default keychain escalates to a GUI authorization prompt:
 *
 *   SecKeychainAddGenericPassword -> StorageManager::defaultKeychainUI
 *     -> makeLoginAuthUI -> AuthorizationCopyRights
 *       -> xpc_connection_send_message_with_reply_SYNC -> mach_msg  [blocks]
 *
 * With no GUI session nobody can answer that dialog, and the XPC round-trip is
 * synchronous, so the call never returns. Because every symbol here is a
 * *synchronous* `bun:ffi` call on the main thread, the blocked call also freezes
 * the event loop: no timer fires, nothing logs, and the IPC socket is never
 * bound. `nimbus init` hung forever with no diagnostic at all (issue #932).
 *
 * That also rules out the obvious-looking fix: you cannot wrap a synchronous FFI
 * call in a `Promise.race` timeout, because the timer can never run. The block
 * has to be prevented, not bounded — so interaction is disabled up front and a
 * locked keychain returns `errSecInteractionNotAllowed` immediately instead.
 *
 * A background daemon has no business presenting a modal dialog in any case, and
 * this brings macOS into line with Linux, which already fails fast on a locked
 * keyring rather than waiting on a prompt.
 */
function denyKeychainUserInteraction(): void {
  // Best-effort: if this ever fails we are no worse off than before the fix, and
  // failing startup over it would be a worse outcome than the risk it removes.
  try {
    security.symbols.SecKeychainSetUserInteractionAllowed(0);
  } catch {
    /* best-effort */
  }
}

denyKeychainUserInteraction();

/**
 * Attributes-only find: null password length and data, so the keychain never hands back the
 * secret. It succeeds on an item another build owns, and even in a locked keychain (probe 2c, 4d).
 */
function keychainFindItemRef(key: string): { status: number; itemRef: bigint } {
  const svcBuf = Buffer.from(SERVICE);
  const keyBuf = Buffer.from(key, "utf8");
  const itemRefBuf = Buffer.alloc(8);
  const status = security.symbols.SecKeychainFindGenericPassword(
    null,
    svcBuf.length,
    ptr(svcBuf),
    keyBuf.length,
    ptr(keyBuf),
    null,
    null,
    ptr(itemRefBuf),
  );
  // `Buffer.alloc` zero-fills, so a call that writes no ref leaves 0n; the caller releases the rest.
  return { status, itemRef: itemRefBuf.readBigUInt64LE(0) };
}

/**
 * Whether the keychain `copy` writes a ref for reports `kSecUnlockStateStatus` (bit 1; the probe
 * saw 2 locked, 7 unlocked). `undefined` when unknown: a failed call, a zero ref or a throw. The
 * copied keychain ref is released in `finally`.
 */
function unlockBitOfCopiedKeychain(copy: (out: Buffer) => number): boolean | undefined {
  const keychainBuf = Buffer.alloc(8);
  let keychainRef = 0n;
  try {
    if (copy(keychainBuf) !== ERR_SEC_SUCCESS) return undefined;
    keychainRef = keychainBuf.readBigUInt64LE(0);
    if (keychainRef === 0n) return undefined;
    const statusBuf = Buffer.alloc(4);
    const got = security.symbols.SecKeychainGetStatus(
      addressAsPointer(keychainRef),
      ptr(statusBuf),
    );
    if (got !== ERR_SEC_SUCCESS) return undefined;
    const bits = statusBuf.readUInt32LE(0);
    return (bits & 1) === 1;
  } catch {
    return undefined;
  } finally {
    if (keychainRef !== 0n) {
      try {
        coreFoundation.symbols.CFRelease(addressAsPointer(keychainRef));
      } catch {
        /* best-effort */
      }
    }
  }
}

/** Whether the item's OWN keychain is unlocked; `undefined` for a zero ref or when unknown. */
function keychainItemUnlocked(itemRef: bigint): boolean | undefined {
  if (itemRef === 0n) return undefined;
  return unlockBitOfCopiedKeychain((out) =>
    security.symbols.SecKeychainItemCopyKeychain(addressAsPointer(itemRef), ptr(out)),
  );
}

/** Whether the DEFAULT keychain (where `set()` adds) is unlocked; `undefined` when unknown. */
function keychainDefaultUnlocked(): boolean | undefined {
  return unlockBitOfCopiedKeychain((out) => security.symbols.SecKeychainCopyDefault(ptr(out)));
}

/** The ONLY `SecKeychainItemDelete` call: reached only through `deleteKeychainItemGuarded` (I64). */
function keychainDeleteItem(itemRef: bigint): number {
  return security.symbols.SecKeychainItemDelete(addressAsPointer(itemRef));
}

/** Best-effort `CFRelease`; a no-op on `0n`, because `CFRelease(NULL)` crashes the process. */
function releaseKeychainRef(ref: bigint): void {
  if (ref === 0n) return;
  try {
    coreFoundation.symbols.CFRelease(addressAsPointer(ref));
  } catch {
    /* best-effort */
  }
}

/**
 * A DATA find whose result never reaches JS: it requests the password bytes and frees them (and
 * the item ref) natively at once, best-effort, so only the `OSStatus` comes back.
 */
function keychainDataReadStatus(key: string): number {
  const svcBuf = Buffer.from(SERVICE);
  const keyBuf = Buffer.from(key, "utf8");
  const dataBuf = Buffer.alloc(8);
  const itemRefBuf = Buffer.alloc(8);
  const status = security.symbols.SecKeychainFindGenericPassword(
    null,
    svcBuf.length,
    ptr(svcBuf),
    keyBuf.length,
    ptr(keyBuf),
    ptr(Buffer.alloc(4)),
    ptr(dataBuf),
    ptr(itemRefBuf),
  );
  const pwdPtr = dataBuf.readBigUInt64LE(0);
  if (pwdPtr !== 0n) {
    try {
      security.symbols.SecKeychainItemFreeContent(null, addressAsPointer(pwdPtr));
    } catch {
      /* best-effort: nothing was read, and a retry could free twice */
    }
  }
  releaseKeychainRef(itemRefBuf.readBigUInt64LE(0));
  return status;
}

/** The real FFI binding of the keychain primitives; the decisions live in `darwin-keychain-ops.ts`. */
export const DARWIN_KEYCHAIN_PRIMITIVES: KeychainPrimitives = {
  findItemRef: keychainFindItemRef,
  dataReadStatus: keychainDataReadStatus,
  itemKeychainUnlocked: keychainItemUnlocked,
  defaultKeychainUnlocked: keychainDefaultUnlocked,
  deleteItem: keychainDeleteItem,
  release: releaseKeychainRef,
};

export class DarwinKeychainVault implements NimbusVault {
  private readonly vaultDir: string;
  private readonly indexPath: string;

  constructor(paths: PlatformPaths) {
    this.vaultDir = join(paths.configDir, "vault");
    this.indexPath = join(this.vaultDir, ".keyindex.json");
    // The process-wide setting is applied at module load; re-asserting it per
    // instance costs nothing and keeps the guarantee true if anything in the
    // process re-enabled interaction behind our back.
    denyKeychainUserInteraction();
  }

  private async readIndex(): Promise<string[]> {
    try {
      const raw = await readFile(this.indexPath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return [];
      }
      const keys: string[] = [];
      for (const x of parsed) {
        if (typeof x === "string") {
          keys.push(x);
        }
      }
      return keys.sort(compareVaultKeysAlphabetically);
    } catch {
      return [];
    }
  }

  private async writeIndex(keys: string[]): Promise<void> {
    const unique = [...new Set(keys)].sort(compareVaultKeysAlphabetically);
    await mkdir(this.vaultDir, { recursive: true });
    await writeFile(this.indexPath, `${JSON.stringify(unique)}\n`, "utf8");
  }

  private async removeFromIndex(key: string): Promise<void> {
    const keys = await this.readIndex();
    await this.writeIndex(keys.filter((k) => k !== key));
  }

  private async addToIndex(key: string): Promise<void> {
    const keys = await this.readIndex();
    if (!keys.includes(key)) {
      keys.push(key);
    }
    await this.writeIndex(keys);
  }

  private readPlainPasswordFromKeychainPointer(pwdLen: number, pwdPtr: bigint): string {
    if (pwdLen === 0 || pwdPtr === 0n) {
      return "";
    }
    return Buffer.from(toArrayBuffer(addressAsPointer(pwdPtr), 0, pwdLen)).toString("utf8");
  }

  private serviceAndKeyBuffers(key: string): { svcBuf: Buffer; keyBuf: Buffer } {
    return { svcBuf: Buffer.from(SERVICE), keyBuf: Buffer.from(key, "utf8") };
  }

  private keychainFindGenericPassword(key: string): {
    status: number;
    passwordLengthBuf: Buffer;
    passwordDataOutBuf: Buffer;
    itemRefBuf: Buffer;
  } {
    const { svcBuf, keyBuf } = this.serviceAndKeyBuffers(key);
    const passwordLengthBuf = Buffer.alloc(4);
    const passwordDataOutBuf = Buffer.alloc(8);
    const itemRefBuf = Buffer.alloc(8);
    passwordDataOutBuf.fill(0);
    itemRefBuf.fill(0);

    const status = security.symbols.SecKeychainFindGenericPassword(
      null,
      svcBuf.length,
      ptr(svcBuf),
      keyBuf.length,
      ptr(keyBuf),
      ptr(passwordLengthBuf),
      ptr(passwordDataOutBuf),
      ptr(itemRefBuf),
    );

    return { status, passwordLengthBuf, passwordDataOutBuf, itemRefBuf };
  }

  private releaseFindGenericPasswordOutputs(pwdPtr: bigint, itemRef: bigint): void {
    if (pwdPtr !== 0n) {
      security.symbols.SecKeychainItemFreeContent(null, addressAsPointer(pwdPtr));
    }
    if (itemRef !== 0n) {
      coreFoundation.symbols.CFRelease(addressAsPointer(itemRef));
    }
  }

  private bestEffortReleaseFindGenericPasswordOutputs(pwdPtr: bigint, itemRef: bigint): void {
    if (pwdPtr !== 0n) {
      try {
        security.symbols.SecKeychainItemFreeContent(null, addressAsPointer(pwdPtr));
      } catch {
        /* best-effort */
      }
    }
    if (itemRef !== 0n) {
      try {
        coreFoundation.symbols.CFRelease(addressAsPointer(itemRef));
      } catch {
        /* best-effort */
      }
    }
  }

  /**
   * The ONLY delete path (`set()` and `delete()` both come here). An attributes-only lookup, so an
   * item another build owns can still be replaced, and the delete is refused unless both the item's
   * keychain and the default keychain are known unlocked (I64, `deleteKeychainItemGuarded`).
   *
   * `op` is the caller's operation, not necessarily "delete": `set()` clears any
   * existing item first, so a keychain that refuses this lookup must report the
   * failure as a failed *store*. Reporting "delete failed" during `nimbus init`
   * would send a stuck user looking in the wrong place.
   *
   * Synchronous, like every keychain call it makes: a throw surfaces inside the calling `async`
   * method (`set` / `delete`) and rejects that method's promise, exactly as awaiting a rejection
   * did.
   */
  private deleteKeychainOnly(key: string, op: KeychainOp): void {
    deleteKeychainItemGuarded(DARWIN_KEYCHAIN_PRIMITIVES, key, op);
  }

  async set(key: string, value: string): Promise<void> {
    validateVaultKeyOrThrow(key);
    this.deleteKeychainOnly(key, "store");

    const { svcBuf, keyBuf } = this.serviceAndKeyBuffers(key);
    const pass = Buffer.from(value, "utf8");
    const status = security.symbols.SecKeychainAddGenericPassword(
      null,
      svcBuf.length,
      ptr(svcBuf),
      keyBuf.length,
      ptr(keyBuf),
      pass.length,
      ptr(pass),
      null,
    );
    if (status !== ERR_SEC_SUCCESS) {
      throw new Error(describeKeychainFailure("store", status));
    }
    await this.addToIndex(key);
  }

  get(key: string): Promise<string | null> {
    // Every keychain call here is a synchronous FFI call, so nothing awaits — but `NimbusVault.get`
    // returns a Promise, and a throw (an invalid key, a refused lookup) must REJECT it, exactly as
    // it did when this method was `async`, rather than escape synchronously into a caller that only
    // attached `.catch`. `Promise.try` runs the body immediately with exactly those semantics.
    return Promise.try(() => {
      validateVaultKeyOrThrow(key);
      const { status, passwordLengthBuf, passwordDataOutBuf, itemRefBuf } =
        this.keychainFindGenericPassword(key);

      if (status === ERR_SEC_ITEM_NOT_FOUND) {
        return null;
      }
      if (status !== ERR_SEC_SUCCESS) {
        // A refusal of an item whose keychain is known unlocked: another build owns it. A locked
        // (or unknown) keychain keeps the #932 fail-fast text unchanged.
        if (
          isInteractionBlockedStatus(status) &&
          resolveKeychainRefusal(DARWIN_KEYCHAIN_PRIMITIVES, key, status) === "foreign"
        ) {
          throw new VaultItemUnreadableError(key);
        }
        throw new Error(describeKeychainFailure("read", status));
      }

      const pwdLen = passwordLengthBuf.readUInt32LE(0);
      const pwdPtr = passwordDataOutBuf.readBigUInt64LE(0);
      const itemRef = itemRefBuf.readBigUInt64LE(0);

      let plain: string;
      try {
        plain = this.readPlainPasswordFromKeychainPointer(pwdLen, pwdPtr);
        this.releaseFindGenericPasswordOutputs(pwdPtr, itemRef);
      } catch (err) {
        this.bestEffortReleaseFindGenericPasswordOutputs(pwdPtr, itemRef);
        throw err;
      }

      return plain;
    });
  }

  /**
   * What `get(key)` would give, without its value: a successful data find frees the bytes at
   * once, never building a JS string, so a boot sweep can classify every key with no secret in
   * the JS heap.
   */
  probeReadable(key: string): Promise<VaultProbe> {
    return Promise.try((): VaultProbe => {
      validateVaultKeyOrThrow(key);
      const status = keychainDataReadStatus(key);
      if (status === ERR_SEC_SUCCESS) return "readable";
      if (status === ERR_SEC_ITEM_NOT_FOUND) return "absent";
      if (isInteractionBlockedStatus(status)) {
        const refusal = resolveKeychainRefusal(DARWIN_KEYCHAIN_PRIMITIVES, key, status);
        return refusal === "foreign" ? "unreadable" : "locked";
      }
      throw new Error(describeKeychainFailure("read", status));
    });
  }

  async delete(key: string): Promise<void> {
    validateVaultKeyOrThrow(key);
    this.deleteKeychainOnly(key, "delete");
    await this.removeFromIndex(key);
  }

  async listKeys(prefix?: string): Promise<string[]> {
    const keys = await this.readIndex();
    if (prefix === undefined || prefix.length === 0) {
      return keys;
    }
    return keys.filter((k) => k.startsWith(prefix));
  }
}
