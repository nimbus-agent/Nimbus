import { describe, expect, test } from "bun:test";

import { POLICY_SIGNING_PRIVKEY, POLICY_SIGNING_PUBKEY } from "../policy/anchor-keypair.ts";
import {
  describeKeychainFailure,
  ERR_SEC_INTERACTION_NOT_ALLOWED,
} from "./darwin-keychain-status.ts";
import type { NimbusVault, VaultProbe } from "./nimbus-vault.ts";
import { createRecoveringVault } from "./recovering-vault.ts";
import { createUnreadableLedger } from "./unreadable-ledger.ts";
import { VaultItemUnreadableError } from "./vault-errors.ts";
import { replacedNotice } from "./vault-recovery-messages.ts";

const CANARY = "sk-CANARY-123";
const BLOCKED_STATUS = ERR_SEC_INTERACTION_NOT_ALLOWED;

/** A Map plus a set of "foreign" keys whose `get` throws `VaultItemUnreadableError`. */
class FakeInnerVault implements NimbusVault {
  readonly store = new Map<string, string>();
  readonly foreign = new Set<string>();
  getError: Error | undefined;

  get(key: string): Promise<string | null> {
    if (this.getError !== undefined) return Promise.reject(this.getError);
    if (this.foreign.has(key)) return Promise.reject(new VaultItemUnreadableError(key));
    return Promise.resolve(this.store.get(key) ?? null);
  }

  set(key: string, value: string): Promise<void> {
    this.foreign.delete(key);
    this.store.set(key, value);
    return Promise.resolve();
  }

  delete(key: string): Promise<void> {
    this.foreign.delete(key);
    this.store.delete(key);
    return Promise.resolve();
  }

  listKeys(prefix?: string): Promise<string[]> {
    const all = [...new Set([...this.store.keys(), ...this.foreign])].sort();
    return Promise.resolve(prefix === undefined ? all : all.filter((k) => k.startsWith(prefix)));
  }
}

class ProbingInnerVault extends FakeInnerVault {
  probeReadable(key: string): Promise<VaultProbe> {
    if (this.foreign.has(key)) return Promise.resolve("unreadable");
    return Promise.resolve(this.store.has(key) ? "readable" : "absent");
  }
}

function setup(inner: NimbusVault = new FakeInnerVault()) {
  const ledger = createUnreadableLedger();
  const logs: string[] = [];
  const vault = createRecoveringVault(inner, ledger, { info: (m) => logs.push(m) });
  return { ledger, logs, vault };
}

describe("createRecoveringVault", () => {
  test("an unreadable get returns null and records the key", async () => {
    const inner = new FakeInnerVault();
    inner.foreign.add("github.pat");
    const { ledger, vault } = setup(inner);
    expect(await vault.get("github.pat")).toBeNull();
    expect(ledger.keys()).toEqual(["github.pat"]);
  });

  test("set and delete clear the key", async () => {
    const inner = new FakeInnerVault();
    inner.foreign.add("github.pat");
    inner.foreign.add("openai.api_key");
    const { ledger, vault } = setup(inner);
    await vault.get("github.pat");
    await vault.get("openai.api_key");
    await vault.set("github.pat", "v");
    expect(ledger.has("github.pat")).toBe(false);
    expect(await vault.get("github.pat")).toBe("v");
    await vault.delete("openai.api_key");
    expect(ledger.keys()).toEqual([]);
  });

  test("set of a regenerate-class key logs M3's replace form once per group", async () => {
    const inner = new FakeInnerVault();
    inner.foreign.add(POLICY_SIGNING_PRIVKEY);
    inner.foreign.add(POLICY_SIGNING_PUBKEY);
    const { ledger, logs, vault } = setup(inner);
    await vault.get(POLICY_SIGNING_PRIVKEY);
    await vault.get(POLICY_SIGNING_PUBKEY);
    await vault.set(POLICY_SIGNING_PRIVKEY, "a");
    await vault.set(POLICY_SIGNING_PUBKEY, "b");
    expect(logs).toEqual([replacedNotice("policy")]);
    expect(logs[0]).toContain("so Nimbus replaced it with a new one.");
    expect(logs[0]).not.toContain("deleted");
    expect(ledger.regenerated()).toEqual(["policy"]);
  });

  test("a set of a key that was never recorded logs nothing", async () => {
    const { logs, vault } = setup();
    await vault.set(POLICY_SIGNING_PRIVKEY, "a");
    expect(logs).toEqual([]);
  });

  test("a locked error and a generic error propagate unchanged", async () => {
    const inner = new FakeInnerVault();
    const { ledger, vault } = setup(inner);
    const locked = new Error(describeKeychainFailure("read", BLOCKED_STATUS));
    inner.getError = locked;
    await expect(vault.get("github.pat")).rejects.toBe(locked);
    const generic = new Error("boom");
    inner.getError = generic;
    await expect(vault.get("github.pat")).rejects.toBe(generic);
    expect(ledger.keys()).toEqual([]);
  });

  test("no value reaches the ledger or the log", async () => {
    const inner = new FakeInnerVault();
    inner.store.set("openai.api_key", CANARY);
    inner.foreign.add(POLICY_SIGNING_PRIVKEY);
    const { ledger, logs, vault } = setup(inner);
    expect(await vault.get("openai.api_key")).toBe(CANARY);
    await vault.get(POLICY_SIGNING_PRIVKEY);
    await vault.set(POLICY_SIGNING_PRIVKEY, CANARY);
    const seen = JSON.stringify({ keys: ledger.keys(), regen: ledger.regenerated(), logs });
    expect(seen).not.toContain(CANARY);
    expect(logs).toHaveLength(1);
  });

  test("listKeys delegates", async () => {
    const inner = new FakeInnerVault();
    inner.store.set("a.b", "1");
    const { vault } = setup(inner);
    expect(await vault.listKeys()).toEqual(["a.b"]);
    expect(await vault.listKeys("x")).toEqual([]);
  });

  test("probeReadable is present only when the inner vault has it", async () => {
    expect(setup(new FakeInnerVault()).vault.probeReadable).toBeUndefined();
    const inner = new ProbingInnerVault();
    inner.foreign.add("github.pat");
    const { ledger, vault } = setup(inner);
    expect(await vault.probeReadable?.("github.pat")).toBe("unreadable");
    expect(await vault.probeReadable?.("nope.key")).toBe("absent");
    // A probe classifies; it never records.
    expect(ledger.keys()).toEqual([]);
  });

  test("holdsNothing is passed on only when the inner vault has it", async () => {
    expect(setup(new FakeInnerVault()).vault.holdsNothing).toBeUndefined();
    const inner = Object.assign(new FakeInnerVault(), {
      holdsNothing: async (key: string) => key === "nope.key",
    });
    const { vault } = setup(inner);
    expect(await vault.holdsNothing?.("nope.key")).toBe(true);
    expect(await vault.holdsNothing?.("github.pat")).toBe(false);
  });

  test("works without a logger", async () => {
    const inner = new FakeInnerVault();
    inner.foreign.add(POLICY_SIGNING_PRIVKEY);
    const ledger = createUnreadableLedger();
    const vault = createRecoveringVault(inner, ledger);
    await vault.get(POLICY_SIGNING_PRIVKEY);
    await vault.set(POLICY_SIGNING_PRIVKEY, "a");
    expect(ledger.regenerated()).toEqual(["policy"]);
  });
});
