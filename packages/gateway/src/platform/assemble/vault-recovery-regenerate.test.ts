/**
 * The sweep -> regeneration seam at runtime (final review M-7). One simulated macOS keychain whose
 * `delete` and `set` go through the REAL I64 guard (`deleteKeychainItemGuarded`) and whose refused
 * reads go through the real `resolveKeychainRefusal`, as `vault/darwin.ts` wires them. Only the
 * Security.framework calls are simulated, so this runs on every OS and never touches a keychain.
 */
import { describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../../connectors/connector-sync-test-helpers.ts";
import {
  ensureAnchorKeypair,
  POLICY_SIGNING_PRIVKEY,
  POLICY_SIGNING_PUBKEY,
} from "../../policy/anchor-keypair.ts";
import {
  deleteKeychainItemGuarded,
  type KeychainPrimitives,
  resolveKeychainRefusal,
} from "../../vault/darwin-keychain-ops.ts";
import {
  describeKeychainFailure,
  ERR_SEC_AUTH_FAILED,
  ERR_SEC_INTERACTION_NOT_ALLOWED,
  ERR_SEC_ITEM_NOT_FOUND,
  ERR_SEC_SUCCESS,
} from "../../vault/darwin-keychain-status.ts";
import type { NimbusVault, VaultProbe } from "../../vault/nimbus-vault.ts";
import { createRecoveringVault } from "../../vault/recovering-vault.ts";
import { createUnreadableLedger } from "../../vault/unreadable-ledger.ts";
import { VaultItemUnreadableError } from "../../vault/vault-errors.ts";
import { regeneratedNotice } from "../../vault/vault-recovery-messages.ts";
import { sweepUnreadableVaultKeysOrWarn } from "./vault-recovery-boot.ts";

/** A 32-byte value in base64, so `ensureAnchorKeypair` would accept it if it could read it. */
const OLD_KEY_B64 = Buffer.alloc(32, 7).toString("base64");

interface Item {
  value: string;
  /** Stored by a different Nimbus build: this build's data read is refused. */
  foreign: boolean;
}

/** A keychain the gateway sees through the same decisions `darwin.ts` makes. */
class SimulatedKeychain implements NimbusVault {
  readonly items = new Map<string, Item>();
  /** Both the item keychain and the default keychain (one login keychain). */
  locked = false;
  /** Locks the keychain after this many probes: the window between phases 1 and 2. */
  lockAfterProbes = Number.POSITIVE_INFINITY;
  private probes = 0;
  readonly deleteCalls: string[] = [];
  private readonly refs = new Map<bigint, string>();
  private nextRef = 1n;

  private readonly primitives: KeychainPrimitives = {
    findItemRef: (key) => {
      if (!this.items.has(key)) return { status: ERR_SEC_ITEM_NOT_FOUND, itemRef: 0n };
      const ref = this.nextRef++;
      this.refs.set(ref, key);
      return { status: ERR_SEC_SUCCESS, itemRef: ref };
    },
    dataReadStatus: (key) => {
      const item = this.items.get(key);
      if (item === undefined) return ERR_SEC_ITEM_NOT_FOUND;
      return item.foreign || this.locked ? ERR_SEC_AUTH_FAILED : ERR_SEC_SUCCESS;
    },
    itemKeychainUnlocked: () => !this.locked,
    defaultKeychainUnlocked: () => !this.locked,
    deleteItem: (ref) => {
      const key = this.refs.get(ref);
      if (key === undefined) return ERR_SEC_ITEM_NOT_FOUND;
      this.deleteCalls.push(key);
      this.items.delete(key);
      return ERR_SEC_SUCCESS;
    },
    release: (ref) => {
      this.refs.delete(ref);
    },
  };

  /** The data read's outcome: `darwin.ts` sees -25293 for a foreign item AND for a locked keychain. */
  private refusedRead(key: string): "foreign" | "locked" | null {
    const item = this.items.get(key);
    if (item === undefined) return null;
    if (!item.foreign && !this.locked) return null;
    return resolveKeychainRefusal(this.primitives, key, ERR_SEC_AUTH_FAILED);
  }

  get(key: string): Promise<string | null> {
    return Promise.try(() => {
      const refusal = this.refusedRead(key);
      if (refusal === "foreign") throw new VaultItemUnreadableError(key);
      if (refusal === "locked") {
        throw new Error(describeKeychainFailure("read", ERR_SEC_AUTH_FAILED));
      }
      return this.items.get(key)?.value ?? null;
    });
  }

  set(key: string, value: string): Promise<void> {
    return Promise.try(() => {
      deleteKeychainItemGuarded(this.primitives, key, "store");
      if (this.locked) {
        throw new Error(describeKeychainFailure("store", ERR_SEC_INTERACTION_NOT_ALLOWED));
      }
      this.items.set(key, { value, foreign: false });
    });
  }

  delete(key: string): Promise<void> {
    return Promise.try(() => deleteKeychainItemGuarded(this.primitives, key, "delete"));
  }

  listKeys(): Promise<string[]> {
    return Promise.resolve([...this.items.keys()].sort());
  }

  probeReadable(key: string): Promise<VaultProbe> {
    return Promise.try((): VaultProbe => {
      if (!this.items.has(key)) return "absent";
      const refusal = this.refusedRead(key);
      this.probes += 1;
      if (this.probes >= this.lockAfterProbes) this.locked = true;
      if (refusal === null) return "readable";
      return refusal === "foreign" ? "unreadable" : "locked";
    });
  }
}

function foreignPolicyPair(): SimulatedKeychain {
  const kc = new SimulatedKeychain();
  kc.items.set(POLICY_SIGNING_PRIVKEY, { value: OLD_KEY_B64, foreign: true });
  kc.items.set(POLICY_SIGNING_PUBKEY, { value: OLD_KEY_B64, foreign: true });
  return kc;
}

function bootOver(kc: SimulatedKeychain) {
  const vaultLedger = createUnreadableLedger();
  const info: string[] = [];
  const warn: string[] = [];
  const logger = { info: (m: string) => info.push(m), warn: (m: string) => warn.push(m) };
  const vault = createRecoveringVault(kc, vaultLedger, logger);
  const sweep = () =>
    sweepUnreadableVaultKeysOrWarn({ vault, vaultLedger, db: createMemoryIndexDb(), logger });
  return { vault, vaultLedger, info, warn, sweep };
}

describe("sweep, then ensureAnchorKeypair, over one simulated keychain", () => {
  test("an unreadable policy pair is deleted through the guard and regenerated on the same boot", async () => {
    const kc = foreignPolicyPair();
    const b = bootOver(kc);
    await b.sweep();
    expect(kc.deleteCalls).toEqual([POLICY_SIGNING_PRIVKEY, POLICY_SIGNING_PUBKEY]);
    expect(kc.items.size).toBe(0);
    expect(b.info).toEqual([regeneratedNotice("policy")]);

    const { privkeyB64, pubkeyB64 } = await ensureAnchorKeypair(b.vault);
    expect(privkeyB64).not.toBe(OLD_KEY_B64);
    expect(kc.items.get(POLICY_SIGNING_PRIVKEY)).toEqual({ value: privkeyB64, foreign: false });
    expect(kc.items.get(POLICY_SIGNING_PUBKEY)).toEqual({ value: pubkeyB64, foreign: false });
    // The group was announced once, by the sweep; the later set adds no second M3.
    expect(b.info).toEqual([regeneratedNotice("policy")]);
    expect(b.vaultLedger.keys()).toEqual([]);
    // A second call reads the key it just made.
    expect((await ensureAnchorKeypair(b.vault)).privkeyB64).toBe(privkeyB64);
  });

  test("a locked keychain leaves the pair untouched and the first read fails fast", async () => {
    const kc = foreignPolicyPair();
    kc.locked = true;
    const b = bootOver(kc);
    await b.sweep();
    expect(kc.deleteCalls).toEqual([]);
    expect(b.info).toEqual([]);
    expect(b.warn).toEqual([]);
    await expect(ensureAnchorKeypair(b.vault)).rejects.toThrow("OSStatus -25293");
    expect(kc.deleteCalls).toEqual([]);
    expect(kc.items.get(POLICY_SIGNING_PRIVKEY)).toEqual({ value: OLD_KEY_B64, foreign: true });
    expect(kc.items.get(POLICY_SIGNING_PUBKEY)).toEqual({ value: OLD_KEY_B64, foreign: true });
  });

  test("a keychain that locks after the probe: the guard refuses the delete, nothing is lost", async () => {
    const kc = foreignPolicyPair();
    kc.lockAfterProbes = 2; // both keys probe as unreadable, then the keychain locks
    const b = bootOver(kc);
    await b.sweep();
    expect(kc.deleteCalls).toEqual([]);
    expect(kc.items.size).toBe(2);
    expect(b.info).toEqual([]);
    expect(b.warn).toHaveLength(1);
    expect(b.warn[0]).toContain("Vault delete failed (OSStatus -25308)");
    await expect(ensureAnchorKeypair(b.vault)).rejects.toThrow("OSStatus -25293");
    expect(kc.items.get(POLICY_SIGNING_PRIVKEY)).toEqual({ value: OLD_KEY_B64, foreign: true });
  });
});
