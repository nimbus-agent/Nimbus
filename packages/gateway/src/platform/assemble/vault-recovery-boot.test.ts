import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { stripComments } from "../../../../../scripts/structure-audit/lib.ts";

import { createMemoryIndexDb } from "../../connectors/connector-sync-test-helpers.ts";
import { getConnectorHealth, transitionHealth } from "../../connectors/health.ts";
import { RECOVERY_SEED_VAULT_KEY } from "../../db/recovery-seed.ts";
import { PUBLISHER_KEY_VAULT_PREFIX } from "../../extensions/publisher-keys.ts";
import { POLICY_SIGNING_PRIVKEY } from "../../policy/anchor-keypair.ts";
import {
  describeKeychainFailure,
  ERR_SEC_INTERACTION_NOT_ALLOWED,
} from "../../vault/darwin-keychain-status.ts";
import type { NimbusVault, VaultProbe } from "../../vault/nimbus-vault.ts";
import { createRecoveringVault } from "../../vault/recovering-vault.ts";
import {
  createUnreadableLedger,
  type UnreadableVaultLedger,
} from "../../vault/unreadable-ledger.ts";
import { VaultItemUnreadableError } from "../../vault/vault-errors.ts";
import {
  connectorUnreadableDetail,
  regeneratedNotice,
  unreadableBootNotice,
} from "../../vault/vault-recovery-messages.ts";
import type { PlatformPaths } from "../paths.ts";
import { createBootVault, sweepUnreadableVaultKeysOrWarn } from "./vault-recovery-boot.ts";

const LOCKED_TEXT = describeKeychainFailure("delete", ERR_SEC_INTERACTION_NOT_ALLOWED);
const GITHUB_IDS = ["github", "github_actions", "github_billing"];
const PUBLISHER_KEY = `${PUBLISHER_KEY_VAULT_PREFIX}acme`;

/**
 * A Map of readable values plus a probe script for the rest. `delete` removes a key from both,
 * and throws the error scripted for that key, if any, before removing anything.
 */
class ScriptedVault implements NimbusVault {
  readonly store = new Map<string, string>();
  readonly script = new Map<string, VaultProbe | Error>();
  readonly deleteErrors = new Map<string, Error>();
  readonly deleted: string[] = [];
  readonly probed: string[] = [];

  get(key: string): Promise<string | null> {
    if (this.script.get(key) === "unreadable") {
      return Promise.reject(new VaultItemUnreadableError(key));
    }
    return Promise.resolve(this.store.get(key) ?? null);
  }

  set(key: string, value: string): Promise<void> {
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
    return Promise.resolve([...new Set([...this.store.keys(), ...this.script.keys()])].sort());
  }

  probeReadable(key: string): Promise<VaultProbe> {
    this.probed.push(key);
    const s = this.script.get(key);
    if (s instanceof Error) return Promise.reject(s);
    if (s !== undefined) return Promise.resolve(s);
    return Promise.resolve(this.store.has(key) ? "readable" : "absent");
  }
}

interface Boot {
  db: Database;
  ledger: UnreadableVaultLedger;
  vault: NimbusVault;
  info: string[];
  warn: string[];
  run(): Promise<void>;
}

function boot(fake: NimbusVault, db: Database = createMemoryIndexDb()): Boot {
  const ledger = createUnreadableLedger();
  const info: string[] = [];
  const warn: string[] = [];
  const logger = { info: (m: string) => info.push(m), warn: (m: string) => warn.push(m) };
  const vault = createRecoveringVault(fake, ledger, logger);
  const run = () => sweepUnreadableVaultKeysOrWarn({ vault, ledger, db, logger });
  return { db, ledger, vault, info, warn, run };
}

function healthRowCount(db: Database): number {
  return db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM connector_health_history").get()
    ?.n as number;
}

function githubAndPolicy(): ScriptedVault {
  const fake = new ScriptedVault();
  fake.script.set("github.pat", "unreadable");
  fake.script.set(POLICY_SIGNING_PRIVKEY, "unreadable");
  fake.store.set("slack.token", "ok");
  return fake;
}

describe("sweepUnreadableVaultKeysOrWarn", () => {
  test("unreadable github.pat + policy.signing.privkey", async () => {
    const fake = githubAndPolicy();
    const b = boot(fake);
    await b.run();
    for (const id of GITHUB_IDS) {
      const snap = getConnectorHealth(b.db, id);
      expect(snap.state).toBe("unauthenticated");
      expect(snap.lastError).toBe(connectorUnreadableDetail(id));
    }
    expect(fake.deleted).toEqual([POLICY_SIGNING_PRIVKEY]);
    expect(b.info).toEqual([regeneratedNotice("policy")]);
    expect(b.warn).toEqual([
      unreadableBootNotice({ count: 2, groups: ["policy"], connectors: GITHUB_IDS, reenter: [] }),
    ]);
    expect(b.ledger.keys()).toEqual(["github.pat"]);
    expect(b.ledger.regenerated()).toEqual(["policy"]);
  });

  test("a second sweep after recovery logs no M3 and names no regenerated group", async () => {
    const fake = githubAndPolicy();
    const db = createMemoryIndexDb();
    await boot(fake, db).run();
    const second = boot(fake, db);
    await second.run();
    expect(second.info).toEqual([]);
    expect(second.warn).toHaveLength(1);
    expect(second.warn[0]).not.toContain("New keys were generated for");
    expect(second.warn[0]).toContain("github");
    expect(fake.deleted).toEqual([POLICY_SIGNING_PRIVKEY]);
  });

  test("a second sweep after the owner re-entered everything logs nothing", async () => {
    const fake = githubAndPolicy();
    await boot(fake).run();
    await fake.set("github.pat", "new");
    const second = boot(fake);
    await second.run();
    expect(second.info).toEqual([]);
    expect(second.warn).toEqual([]);
    expect(second.ledger.keys()).toEqual([]);
  });

  test("a locked result anywhere stops the sweep with zero deletes, transitions and ledger entries", async () => {
    const fake = new ScriptedVault();
    fake.script.set(RECOVERY_SEED_VAULT_KEY, "unreadable");
    fake.script.set("github.pat", "locked");
    fake.script.set(POLICY_SIGNING_PRIVKEY, "unreadable");
    const b = boot(fake);
    await b.run();
    expect(fake.probed).toEqual([RECOVERY_SEED_VAULT_KEY, "github.pat"]);
    expect(fake.deleted).toEqual([]);
    expect(healthRowCount(b.db)).toBe(0);
    expect(b.ledger.keys()).toEqual([]);
    expect(b.ledger.regenerated()).toEqual([]);
    expect(b.info).toEqual([]);
    expect(b.warn).toEqual([]);
  });

  test("a delete refused as locked logs no regeneration and changes nothing else", async () => {
    const fake = githubAndPolicy();
    fake.deleteErrors.set(POLICY_SIGNING_PRIVKEY, new Error(LOCKED_TEXT));
    const b = boot(fake);
    await b.run();
    expect(b.info).toEqual([]);
    expect(b.warn).toHaveLength(1);
    expect(b.warn[0]).toContain(LOCKED_TEXT);
    expect(b.warn[0]).not.toContain("Sign in again to");
    expect(b.ledger.keys()).toEqual([]);
    expect(b.ledger.regenerated()).toEqual([]);
    expect(healthRowCount(b.db)).toBe(0);
    expect(fake.store.has(POLICY_SIGNING_PRIVKEY) || fake.script.has(POLICY_SIGNING_PRIVKEY)).toBe(
      true,
    );
  });

  test("a later delete failure still announces the groups already deleted", async () => {
    const fake = new ScriptedVault();
    fake.script.set(RECOVERY_SEED_VAULT_KEY, "unreadable");
    fake.script.set(POLICY_SIGNING_PRIVKEY, "unreadable");
    fake.script.set("github.pat", "unreadable");
    const boom = new Error("delete exploded");
    fake.deleteErrors.set(POLICY_SIGNING_PRIVKEY, boom);
    const b = boot(fake);
    await b.run();
    expect(fake.deleted).toEqual([RECOVERY_SEED_VAULT_KEY]);
    expect(b.info).toEqual([regeneratedNotice("backup")]);
    expect(b.warn).toHaveLength(1);
    expect(b.warn[0]).toContain(boom.message);
    expect(b.warn[0]).not.toContain("Sign in again to");
    expect(healthRowCount(b.db)).toBe(0);
    expect(b.ledger.regenerated()).toEqual(["backup"]);
    expect(fake.script.get(POLICY_SIGNING_PRIVKEY)).toBe("unreadable");
  });

  test("a non-lock delete failure skips phase 3; the owner key is ledgered on its first read", async () => {
    const fake = githubAndPolicy();
    fake.deleteErrors.set(POLICY_SIGNING_PRIVKEY, new Error("generic"));
    const b = boot(fake);
    await b.run();
    expect(healthRowCount(b.db)).toBe(0);
    expect(b.ledger.has("github.pat")).toBe(false);
    expect(await b.vault.get("github.pat")).toBeNull();
    expect(b.ledger.has("github.pat")).toBe(true);
  });

  test("owner-entered secrets are never deleted", async () => {
    const fake = new ScriptedVault();
    fake.script.set("openai.api_key", "unreadable");
    fake.script.set(PUBLISHER_KEY, "unreadable");
    const b = boot(fake);
    await b.run();
    expect(fake.deleted).toEqual([]);
    expect(b.info).toEqual([]);
    expect(b.ledger.keys()).toEqual([PUBLISHER_KEY, "openai.api_key"].sort());
    expect(b.warn).toEqual([
      unreadableBootNotice({
        count: 2,
        groups: [],
        connectors: [],
        reenter: [PUBLISHER_KEY, "openai.api_key"].sort(),
      }),
    ]);
  });

  test("each regenerated group is announced once, however many of its keys were removed", async () => {
    const fake = new ScriptedVault();
    fake.script.set(POLICY_SIGNING_PRIVKEY, "unreadable");
    fake.script.set("policy.signing.pubkey", "unreadable");
    const b = boot(fake);
    await b.run();
    expect(fake.deleted).toHaveLength(2);
    expect(b.info).toEqual([regeneratedNotice("policy")]);
    expect(b.warn).toEqual([
      unreadableBootNotice({ count: 2, groups: ["policy"], connectors: [], reenter: [] }),
    ]);
    // M2 lists the group once.
    expect(b.warn[0]?.split("policy signing key")).toHaveLength(2);
  });

  test("no probeReadable is a no-op", async () => {
    const fake = githubAndPolicy();
    const plain: NimbusVault = {
      get: (k) => fake.get(k),
      set: (k, v) => fake.set(k, v),
      delete: (k) => fake.delete(k),
      listKeys: () => fake.listKeys(),
    };
    const b = boot(plain);
    await b.run();
    expect(fake.deleted).toEqual([]);
    expect(b.info).toEqual([]);
    expect(b.warn).toEqual([]);
    expect(healthRowCount(b.db)).toBe(0);
  });

  test("all readable logs nothing", async () => {
    const fake = new ScriptedVault();
    fake.store.set("github.pat", "a");
    fake.store.set(POLICY_SIGNING_PRIVKEY, "b");
    const b = boot(fake);
    await b.run();
    expect(b.info).toEqual([]);
    expect(b.warn).toEqual([]);
    expect(b.ledger.keys()).toEqual([]);
  });

  test("ephemeral keys are not probed", async () => {
    const fake = new ScriptedVault();
    fake.script.set("toolgen.mytool.api_example_com", "unreadable");
    fake.store.set("github.pat", "a");
    const b = boot(fake);
    await b.run();
    expect(fake.probed).toEqual(["github.pat"]);
    expect(b.warn).toEqual([]);
  });

  test("a throwing probe warns once and records nothing", async () => {
    const fake = new ScriptedVault();
    fake.script.set(POLICY_SIGNING_PRIVKEY, "unreadable");
    fake.script.set("zz.key", new Error("Vault read failed (OSStatus -1)"));
    const b = boot(fake);
    await b.run();
    expect(b.warn).toHaveLength(1);
    expect(b.warn[0]).toContain("OSStatus -1");
    expect(b.info).toEqual([]);
    expect(fake.deleted).toEqual([]);
    expect(b.ledger.keys()).toEqual([]);
  });

  test("a failed health write in phase 3 warns, still ledgers the owner keys and logs M2", async () => {
    const db = createMemoryIndexDb();
    db.close();
    const b = boot(githubAndPolicy(), db);
    await b.run();
    expect(b.info).toEqual([regeneratedNotice("policy")]);
    expect(b.warn).toHaveLength(2);
    expect(b.warn[0]).toContain("vault: could not mark the affected connectors: ");
    expect(b.warn[1]).toBe(
      unreadableBootNotice({ count: 2, groups: ["policy"], connectors: GITHUB_IDS, reenter: [] }),
    );
    expect(b.ledger.keys()).toEqual(["github.pat"]);
  });

  test("a non-Error throw is reported by its text", async () => {
    const fake = new ScriptedVault();
    fake.script.set(POLICY_SIGNING_PRIVKEY, "unreadable");
    fake.deleteErrors.set(POLICY_SIGNING_PRIVKEY, "plain string" as unknown as Error);
    const b = boot(fake);
    await b.run();
    expect(b.warn[0]).toContain("plain string");
  });

  test("a connector whose row says configured = 0 reads unauthenticated after the sweep", async () => {
    const db = createMemoryIndexDb();
    transitionHealth(db, "github_actions", { type: "not_configured" });
    expect(getConnectorHealth(db, "github_actions").state).toBe("not_configured");
    await boot(githubAndPolicy(), db).run();
    expect(getConnectorHealth(db, "github_actions").state).toBe("unauthenticated");
  });
});

/** Every index of `needle` in `src`. */
function indexesOf(src: string, needle: string): number[] {
  const out: number[] = [];
  for (let i = src.indexOf(needle); i !== -1; i = src.indexOf(needle, i + 1)) out.push(i);
  return out;
}

/**
 * Why the boot order in `assemble.ts` source is wrong, or `[]`. Comments are stripped first. The
 * boot vault and the sweep must each appear exactly once; the sweep follows `createBootVault(` and
 * precedes the LLM registry read and EVERY `ensureAnchorKeypair(` call (there are two today, so
 * that needle is checked against its first occurrence and must appear at least once).
 */
function bootOrderViolations(source: string): string[] {
  const src = stripComments(source);
  const problems: string[] = [];
  const once = (needle: string): number => {
    const at = indexesOf(src, needle);
    if (at.length !== 1) problems.push(`${needle} appears ${String(at.length)} times, not once`);
    return at[0] ?? -1;
  };
  const boot = once("createBootVault(");
  const sweep = once("sweepUnreadableVaultKeysOrWarn(");
  const llm = once("buildLlmRegistryFromToml(");
  const anchors = indexesOf(src, "ensureAnchorKeypair(");
  if (anchors.length === 0) problems.push("ensureAnchorKeypair( does not appear");
  if (problems.length > 0) return problems;
  if (!(boot < sweep)) problems.push("the sweep runs before createBootVault");
  if (!(sweep < llm)) problems.push("the sweep runs after buildLlmRegistryFromToml");
  if (!(sweep < Math.min(...anchors))) problems.push("the sweep runs after ensureAnchorKeypair");
  return problems;
}

describe("assemble.ts boot order", () => {
  test("the sweep runs after createBootVault and before the first Vault reads", () => {
    const src = readFileSync(join(import.meta.dir, "..", "assemble.ts"), "utf8");
    expect(bootOrderViolations(src)).toEqual([]);
  });

  test("the order check can fail", () => {
    const good = [
      "const v = createBootVault(p);",
      "sweepUnreadableVaultKeysOrWarn(d);",
      "buildLlmRegistryFromToml(db);",
      "ensureAnchorKeypair(v);",
      "ensureAnchorKeypair(v);",
    ];
    expect(bootOrderViolations(good.join("\n"))).toEqual([]);
    const late = [good[0], good[2], good[3], good[1]].join("\n");
    expect(bootOrderViolations(late)).toEqual([
      "the sweep runs after buildLlmRegistryFromToml",
      "the sweep runs after ensureAnchorKeypair",
    ]);
    const early = [good[1], good[0], good[2], good[3]].join("\n");
    expect(bootOrderViolations(early)).toEqual(["the sweep runs before createBootVault"]);
    // A call only in a comment does not count.
    const commented = [good[0], `// ${String(good[1])}`, good[2], good[3]].join("\n");
    expect(bootOrderViolations(commented)).toEqual([
      "sweepUnreadableVaultKeysOrWarn( appears 0 times, not once",
    ]);
    const twice = [good[0], good[1], good[1], good[2], good[3]].join("\n");
    expect(bootOrderViolations(twice)).toEqual([
      "sweepUnreadableVaultKeysOrWarn( appears 2 times, not once",
    ]);
    expect(bootOrderViolations([good[0], good[1], good[2]].join("\n"))).toEqual([
      "ensureAnchorKeypair( does not appear",
    ]);
  });
});

describe("createBootVault", () => {
  const paths = (demo: boolean): PlatformPaths => ({
    configDir: "cfg",
    dataDir: "data",
    logDir: "log",
    socketPath: "sock",
    extensionsDir: "ext",
    tempDir: "tmp",
    sandboxDir: "sandbox",
    ...(demo ? { demo: true } : {}),
  });

  test("createBootVault wraps a custom vault and a demo root's ephemeral vault", async () => {
    const fake = new ScriptedVault();
    fake.script.set("github.pat", "unreadable");
    const info: string[] = [];
    const custom = await createBootVault(paths(false), fake, { info: (m) => info.push(m) });
    expect(await custom.vault.get("github.pat")).toBeNull();
    expect(custom.vaultLedger.keys()).toEqual(["github.pat"]);
    expect(await custom.vault.probeReadable?.("github.pat")).toBe("unreadable");

    const demo = await createBootVault(paths(true), undefined, { info: (m) => info.push(m) });
    await demo.vault.set("a.b", "v");
    expect(await demo.vault.get("a.b")).toBe("v");
    expect(demo.vault.probeReadable).toBeUndefined();
    expect(demo.vaultLedger.keys()).toEqual([]);
    expect(info).toEqual([]);
  });
});
