import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { doctorPrintVaultRecoveryFromSnapshot } from "./doctor-vault-recovery.ts";

describe("doctorPrintVaultRecoveryFromSnapshot (M5)", () => {
  const log: string[] = [];
  const orig = console.log;
  beforeEach(() => {
    log.length = 0;
    console.log = (...a: unknown[]) => {
      log.push(a.map(String).join(" "));
    };
  });
  afterEach(() => {
    console.log = orig;
  });

  const empty = {
    unreadableKeys: [],
    connectors: [],
    reenterKeys: [],
    reinstallPublishers: [],
    regenerated: [],
  };

  test("sign-in names the gateway's deduplicated auth targets, not every affected connector", () => {
    const exit = doctorPrintVaultRecoveryFromSnapshot({
      vaultRecovery: {
        ...empty,
        unreadableKeys: ["github.pat"],
        connectors: ["github", "github_actions", "github_billing"],
        authTargets: ["github"],
      },
    });
    expect(exit).toBe(1);
    expect(log).toEqual([
      "[fail] Vault: 1 saved secret(s) cannot be read by this Nimbus build (a different build stored them).",
      "       Sign in again: nimbus connector auth github",
    ]);
  });

  test("the gateway's exact recovery commands are printed as given", () => {
    const exit = doctorPrintVaultRecoveryFromSnapshot({
      vaultRecovery: {
        ...empty,
        unreadableKeys: ["teamvault.prod.snowflake.password"],
        connectors: ["snowflake"],
        authTargets: [],
        recoveryCommands: [
          "nimbus team vault put prod snowflake --secret snowflake.password=<value>",
        ],
      },
    });
    expect(exit).toBe(1);
    expect(log[1]).toBe(
      "       Store again: nimbus team vault put prod snowflake --secret snowflake.password=<value>",
    );
  });

  test("an older gateway with no authTargets falls back to the affected connectors", () => {
    const exit = doctorPrintVaultRecoveryFromSnapshot({
      vaultRecovery: {
        ...empty,
        unreadableKeys: ["github.pat"],
        connectors: ["github", "github_actions", "github_billing"],
      },
    });
    expect(exit).toBe(1);
    expect(log).toEqual([
      "[fail] Vault: 1 saved secret(s) cannot be read by this Nimbus build (a different build stored them).",
      "       Sign in again: nimbus connector auth github, nimbus connector auth github_actions, nimbus connector auth github_billing",
    ]);
  });

  test("every line when every list has entries", () => {
    const exit = doctorPrintVaultRecoveryFromSnapshot({
      vaultRecovery: {
        unreadableKeys: [
          "extension.publisher_key.acme",
          "github.pat",
          "identity.oidc.client_secret",
          "openai.api_key",
        ],
        connectors: ["github"],
        reenterKeys: ["identity.oidc.client_secret", "openai.api_key"],
        reinstallPublishers: ["acme", "beta-pub"],
        reinstallKeys: ["extension.publisher_key.acme"],
        regenerated: ["policy signing key", "share signing key"],
      },
    });
    expect(exit).toBe(1);
    expect(log).toEqual([
      "[fail] Vault: 4 saved secret(s) cannot be read by this Nimbus build (a different build stored them).",
      "       Sign in again: nimbus connector auth github",
      "       Re-enter: nimbus vault set identity.oidc.client_secret, nimbus vault set openai.api_key",
      "       Deleted, and replaced when next needed: policy signing key, share signing key",
      "       Reinstall the extensions from acme, beta-pub: nimbus extension remove <id>, then nimbus extension install <id> (a local install needs its original path, and --publisher-key if it was given one).",
      "       Removing an extension also deletes its synced data and the credentials it was granted; decide before you remove it.",
      "       Publisher keys this build cannot read: extension.publisher_key.acme",
      "       After reinstalling, run nimbus doctor again. A publisher key that report still lists is an older key no extension can use: remove it with nimbus vault delete <key> (asks for approval).",
    ]);
  });

  test("empty prints nothing", () => {
    expect(doctorPrintVaultRecoveryFromSnapshot({})).toBe(0);
    expect(doctorPrintVaultRecoveryFromSnapshot({ vaultRecovery: empty })).toBe(0);
    // Regenerated groups alone never fail doctor: their features made new keys on their own.
    expect(
      doctorPrintVaultRecoveryFromSnapshot({
        vaultRecovery: { ...empty, regenerated: ["policy signing key"] },
      }),
    ).toBe(0);
    expect(log).toEqual([]);
  });

  test("malformed vaultRecovery prints nothing", () => {
    expect(doctorPrintVaultRecoveryFromSnapshot({ vaultRecovery: "x" })).toBe(0);
    expect(doctorPrintVaultRecoveryFromSnapshot({ vaultRecovery: null })).toBe(0);
    expect(doctorPrintVaultRecoveryFromSnapshot({ vaultRecovery: { unreadableKeys: "x" } })).toBe(
      0,
    );
    expect(log).toEqual([]);
  });

  test("a malformed list is skipped and non-string entries dropped", () => {
    const exit = doctorPrintVaultRecoveryFromSnapshot({
      vaultRecovery: {
        unreadableKeys: ["a.key", 7],
        connectors: "github",
        reenterKeys: [3, "a.key"],
      },
    });
    expect(exit).toBe(1);
    expect(log).toEqual([
      "[fail] Vault: 1 saved secret(s) cannot be read by this Nimbus build (a different build stored them).",
      "       Re-enter: nimbus vault set a.key",
    ]);
  });

  test("control characters from the gateway are stripped", () => {
    doctorPrintVaultRecoveryFromSnapshot({
      vaultRecovery: { ...empty, unreadableKeys: ["k"], reenterKeys: ["k\u001b[2Jx"] },
    });
    expect(log[1]).toBe("       Re-enter: nimbus vault set k[2Jx");
  });
});
