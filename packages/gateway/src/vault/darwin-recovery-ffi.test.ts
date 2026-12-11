import { describe, expect, it } from "bun:test";
import { platform } from "node:os";
import { ERR_SEC_ITEM_NOT_FOUND, ERR_SEC_NO_SUCH_KEYCHAIN } from "./darwin-keychain-status.ts";

/**
 * READ-ONLY ABI check of the recovery primitives against the real Security.framework.
 *
 * Nothing here writes to a keychain. A write test is not safe: production adds with a null
 * keychain, so an add lands in the user's login keychain, and pointing it at a temp keychain needs
 * `security default-keychain -s`, a global setting on a developer Mac. The foreign/locked
 * behaviour is proven by the slice 3d smoke; the decisions are tested on every OS in
 * `darwin-keychain-ops.test.ts` and pinned in `i64-keychain-delete-unlocked.test.ts`.
 */
describe("darwin keychain recovery primitives (read-only)", () => {
  it.skipIf(platform() !== "darwin")(
    "attributes-only lookup of a key nobody stored returns not-found and no ref",
    async () => {
      const { DARWIN_KEYCHAIN_PRIMITIVES } = await import("./darwin.ts");
      const r = DARWIN_KEYCHAIN_PRIMITIVES.findItemRef(`nimbus-ffi-probe.${crypto.randomUUID()}`);
      expect([ERR_SEC_ITEM_NOT_FOUND, ERR_SEC_NO_SUCH_KEYCHAIN]).toContain(r.status);
      expect(r.itemRef).toBe(0n);
    },
  );

  it.skipIf(platform() !== "darwin")(
    "lock state of no item is unknown, without an FFI call",
    async () => {
      const { DARWIN_KEYCHAIN_PRIMITIVES } = await import("./darwin.ts");
      expect(DARWIN_KEYCHAIN_PRIMITIVES.itemKeychainUnlocked(0n)).toBeUndefined();
      // release(0n) is a no-op: CFRelease(NULL) would crash the test process.
      expect(() => DARWIN_KEYCHAIN_PRIMITIVES.release(0n)).not.toThrow();
    },
  );

  it.skipIf(platform() !== "darwin")(
    "the default keychain's lock state reads as a boolean (no item touched)",
    async () => {
      // Exercises SecKeychainCopyDefault + SecKeychainGetStatus for real. The value depends on the
      // runner's keychain, so only its type is asserted.
      const { DARWIN_KEYCHAIN_PRIMITIVES } = await import("./darwin.ts");
      expect(typeof DARWIN_KEYCHAIN_PRIMITIVES.defaultKeychainUnlocked()).toBe("boolean");
    },
  );
});
