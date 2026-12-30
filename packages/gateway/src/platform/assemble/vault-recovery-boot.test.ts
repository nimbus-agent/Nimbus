import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMemoryIndexDb } from "../../connectors/connector-sync-test-helpers.ts";
import { getConnectorHealth, transitionHealth } from "../../connectors/health.ts";
import { restoreUnreadableMicrosoftKeys } from "../../connectors/oauth-service-sign-in.ts";
import { RECOVERY_SEED_VAULT_KEY } from "../../db/recovery-seed.ts";
import { PUBLISHER_KEY_VAULT_PREFIX } from "../../extensions/publisher-keys.ts";
import { POLICY_SIGNING_PRIVKEY } from "../../policy/anchor-keypair.ts";
import { teamVaultKey } from "../../teamvault/team-vault-keys.ts";
import { ScriptedVault } from "../../testing/scripted-vault.ts";
import {
  describeKeychainFailure,
  ERR_SEC_INTERACTION_NOT_ALLOWED,
} from "../../vault/darwin-keychain-status.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { createRecoveringVault } from "../../vault/recovering-vault.ts";
import {
  createUnreadableLedger,
  type UnreadableVaultLedger,
} from "../../vault/unreadable-ledger.ts";
import {
  connectorUnreadableDetail,
  regeneratedNotice,
  unreadableBootNotice,
} from "../../vault/vault-recovery-messages.ts";
import { sweepUnreadableVaultKeysOrWarn } from "./vault-recovery-boot.ts";

const LOCKED_TEXT = describeKeychainFailure("delete", ERR_SEC_INTERACTION_NOT_ALLOWED);
const GITHUB_IDS = [
  "github",
  "github_actions",
  "github_billing",
  "github_security",
  "supply_chain",
];
const PUBLISHER_KEY = `${PUBLISHER_KEY_VAULT_PREFIX}acme`;

interface Boot {
  db: Database;
  ledger: UnreadableVaultLedger;
  vault: NimbusVault;
  info: string[];
  warn: string[];
  run(): Promise<void>;
}

function boot(fake: NimbusVault, db: Database = createMemoryIndexDb(), configDir?: string): Boot {
  const ledger = createUnreadableLedger();
  const info: string[] = [];
  const warn: string[] = [];
  const logger = { info: (m: string) => info.push(m), warn: (m: string) => warn.push(m) };
  const vault = createRecoveringVault(fake, ledger, logger);
  const paths = configDir === undefined ? {} : { paths: { configDir } };
  const run = () =>
    sweepUnreadableVaultKeysOrWarn({ vault, vaultLedger: ledger, db, logger, ...paths });
  return { db, ledger, vault, info, warn, run };
}

/** How many health transitions were recorded for `id`. */
function transitionsOf(db: Database, id: string): number {
  return (
    db
      .query<{ n: number }, [string]>(
        "SELECT COUNT(*) AS n FROM connector_health_history WHERE connector_id = ?",
      )
      .get(id)?.n ?? 0
  );
}

/** M2 with every list empty unless given. */
function m2(p: Partial<Parameters<typeof unreadableBootNotice>[0]> & { count: number }): string {
  return unreadableBootNotice({
    groups: [],
    connectors: [],
    reenter: [],
    reinstallPublishers: [],
    ...p,
  });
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
      // A companion's M4 names the service that owns the credential (github_actions → github).
      expect(snap.lastError).toBe(connectorUnreadableDetail("github"));
    }
    expect(fake.deleted).toEqual([POLICY_SIGNING_PRIVKEY]);
    expect(b.info).toEqual([regeneratedNotice("policy")]);
    expect(b.warn).toEqual([m2({ count: 2, groups: ["policy"], connectors: GITHUB_IDS })]);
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
    expect(second.warn[0]).not.toContain("Deleted, and replaced when next needed");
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

  test("the sweep deletes no owner-entered secret or publisher key", async () => {
    const fake = new ScriptedVault();
    fake.script.set("openai.api_key", "unreadable");
    fake.script.set(PUBLISHER_KEY, "unreadable");
    const b = boot(fake);
    await b.run();
    expect(fake.deleted).toEqual([]);
    expect(b.info).toEqual([]);
    expect(b.ledger.keys()).toEqual([PUBLISHER_KEY, "openai.api_key"].sort());
    // A publisher key is listed under Reinstall (as doctor's M5 does), never under Re-enter.
    expect(b.warn).toEqual([
      m2({ count: 2, reenter: ["openai.api_key"], reinstallPublishers: ["acme"] }),
    ]);
    expect(b.warn[0]).toContain("Re-enter: openai.api_key. Reinstall the extensions from: acme.");
  });

  test("each regenerated group is announced once, however many of its keys were removed", async () => {
    const fake = new ScriptedVault();
    fake.script.set(POLICY_SIGNING_PRIVKEY, "unreadable");
    fake.script.set("policy.signing.pubkey", "unreadable");
    const b = boot(fake);
    await b.run();
    expect(fake.deleted).toHaveLength(2);
    expect(b.info).toEqual([regeneratedNotice("policy")]);
    expect(b.warn).toEqual([m2({ count: 2, groups: ["policy"] })]);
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
    expect(b.warn[1]).toBe(m2({ count: 2, groups: ["policy"], connectors: GITHUB_IDS }));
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

  test("a connector configured another way is not parked (the scheduler's rule)", async () => {
    // teams syncs with the shared microsoft.oauth token, which is readable here.
    const fake = new ScriptedVault();
    fake.store.set("microsoft.oauth", "shared");
    fake.script.set("teams.oauth", "unreadable");
    const b = boot(fake);
    await b.run();
    expect(transitionsOf(b.db, "teams")).toBe(0);
    expect(b.ledger.keys()).toEqual(["teams.oauth"]);
    // M2 still names the sign-in that replaces the unreadable key, as doctor does.
    expect(b.warn).toEqual([m2({ count: 1, connectors: ["teams"] })]);
  });

  test("a team credential pin is read from the config dir", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-vault-sweep-"));
    try {
      writeFileSync(
        join(dir, "nimbus.toml"),
        '[connectors.tableau]\ncredential = "team"\nteam_entry = "analytics"\n',
      );
      const pinned = new ScriptedVault();
      pinned.script.set("tableau.pat_secret", "unreadable");
      pinned.store.set(teamVaultKey("analytics", "tableau.pat_secret"), "team");
      const withPin = boot(pinned, createMemoryIndexDb(), dir);
      await withPin.run();
      expect(transitionsOf(withPin.db, "tableau")).toBe(0);
      // Without the config dir the same vault parks tableau: its personal key is unreadable.
      const unpinned = new ScriptedVault();
      unpinned.script.set("tableau.pat_secret", "unreadable");
      const noPin = boot(unpinned);
      await noPin.run();
      expect(getConnectorHealth(noPin.db, "tableau").state).toBe("unauthenticated");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an unreadable config dir warns and judges every connector by its personal keys", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-vault-sweep-"));
    try {
      writeFileSync(join(dir, "nimbus.toml"), '[connectors.tableau]\ncredential = "bogus"\n');
      const fake = new ScriptedVault();
      fake.script.set("tableau.pat_secret", "unreadable");
      const b = boot(fake, createMemoryIndexDb(), dir);
      await b.run();
      expect(b.warn[0]).toContain("vault: could not read the connector credential pins: ");
      expect(getConnectorHealth(b.db, "tableau").state).toBe("unauthenticated");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a connector check that throws is warned and not parked; the others still are", async () => {
    // teams' check reads microsoft.oauth first; that read throws after the probe passed.
    class SharedReadThrows extends ScriptedVault {
      override get(key: string): Promise<string | null> {
        if (key === "microsoft.oauth") return Promise.reject(new Error("read exploded"));
        return super.get(key);
      }
    }
    const fake = new SharedReadThrows();
    fake.store.set("microsoft.oauth", "shared");
    fake.script.set("teams.bot_app_id", "unreadable");
    fake.script.set("github.pat", "unreadable");
    const b = boot(fake);
    await b.run();
    expect(b.warn[0]).toBe("vault: could not check connector teams: read exploded");
    expect(transitionsOf(b.db, "teams")).toBe(0);
    expect(getConnectorHealth(b.db, "github").state).toBe("unauthenticated");
    expect(b.warn[1]).toBe(m2({ count: 2, connectors: [...GITHUB_IDS, "teams"] }));
  });
});

describe("the boot Microsoft key repair runs before the sweep (assemble.ts order)", () => {
  async function migrateThenSweep(fake: ScriptedVault): Promise<Boot> {
    const b = boot(fake);
    await restoreUnreadableMicrosoftKeys(b.vault);
    await b.run();
    return b;
  }

  test("a per-service token the migration restores is never parked", async () => {
    const fake = new ScriptedVault();
    fake.store.set("microsoft.oauth", "shared");
    fake.script.set("teams.oauth", "unreadable");
    fake.script.set("outlook.oauth", "unreadable");
    const b = await migrateThenSweep(fake);
    expect(fake.store.get("teams.oauth")).toBe("shared");
    expect(fake.store.get("outlook.oauth")).toBe("shared");
    expect(b.ledger.keys()).toEqual([]);
    expect(healthRowCount(b.db)).toBe(0);
    expect(b.warn).toEqual([]);
  });

  test("a shared token of another connector does not replace an unreadable own key", async () => {
    const fake = new ScriptedVault();
    fake.store.set("microsoft.oauth", JSON.stringify({ scopes: ["Files.Read.All"] }));
    fake.script.set("outlook.oauth", "unreadable");
    await migrateThenSweep(fake);
    expect(fake.sets).toEqual([]);
  });

  test("an unreadable Microsoft sign-in parks the connected one, not a removed one", async () => {
    const fake = new ScriptedVault();
    fake.script.set("microsoft.oauth", "unreadable");
    fake.script.set("onedrive.oauth", "unreadable");
    const b = await migrateThenSweep(fake);
    expect(getConnectorHealth(b.db, "onedrive").state).toBe("unauthenticated");
    expect(transitionsOf(b.db, "outlook")).toBe(0);
  });

  test("an unreadable own token with no shared token parks its connector, not its siblings", async () => {
    const fake = new ScriptedVault();
    fake.script.set("outlook.oauth", "unreadable");
    const b = await migrateThenSweep(fake);
    expect(getConnectorHealth(b.db, "outlook").state).toBe("unauthenticated");
    expect(transitionsOf(b.db, "onedrive")).toBe(0);
  });

  test("an unreadable shared token: no throw, nothing copied, the key ledgered", async () => {
    const fake = new ScriptedVault();
    fake.script.set("microsoft.oauth", "unreadable");
    const b = boot(fake);
    await restoreUnreadableMicrosoftKeys(b.vault);
    expect(fake.sets).toEqual([]);
    expect(b.ledger.keys()).toEqual(["microsoft.oauth"]);
    await b.run();
    expect(fake.sets).toEqual([]);
    expect(fake.deleted).toEqual([]);
    expect(b.ledger.has("microsoft.oauth")).toBe(true);
    for (const id of ["onedrive", "outlook", "teams"]) {
      expect(getConnectorHealth(b.db, id).state).toBe("unauthenticated");
    }
  });

  test("an unreadable per-service token with no shared token stays ledgered and parked", async () => {
    const fake = new ScriptedVault();
    fake.script.set("google_gmail.oauth", "unreadable");
    const b = await migrateThenSweep(fake);
    expect(fake.sets).toEqual([]);
    expect(b.ledger.keys()).toEqual(["google_gmail.oauth"]);
    expect(getConnectorHealth(b.db, "gmail").state).toBe("unauthenticated");
  });

  test("a lone unreadable google_photos key asks for nothing: no warning, not ledgered", async () => {
    const fake = new ScriptedVault();
    fake.script.set("google_photos.oauth", "unreadable");
    const b = boot(fake);
    await b.run();
    expect(b.warn).toEqual([]);
    expect(b.ledger.keys()).toEqual([]);
    expect(fake.deleted).toEqual([]);
  });

  test("a locked keychain still fails the migration fast and changes nothing", async () => {
    const fake = new ScriptedVault();
    fake.script.set("microsoft.oauth", "locked");
    const b = boot(fake);
    await expect(restoreUnreadableMicrosoftKeys(b.vault)).rejects.toThrow("OSStatus -25308");
    expect(fake.sets).toEqual([]);
    expect(b.ledger.keys()).toEqual([]);
  });
});
