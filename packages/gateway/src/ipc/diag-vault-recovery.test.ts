import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalIndex } from "../index/local-index.ts";
import { openMigratedDb } from "../index/migrated-db-template.ts";
import { POLICY_SIGNING_PRIVKEY } from "../policy/anchor-keypair.ts";
import { createUnreadableLedger } from "../vault/unreadable-ledger.ts";
import { buildVaultRecoveryDiag, type VaultRecoveryDiag } from "./diag-vault-recovery.ts";
import type { DiagnosticsRpcContext } from "./diagnostics-rpc.ts";
import { dispatchDiagnosticsRpc } from "./diagnostics-rpc.ts";

// Copied from `diagnostics-rpc.test.ts` (that file is at its size baseline): a real migrated index.
function makeCtxWithIndex(dataDir: string): { ctx: DiagnosticsRpcContext; db: Database } {
  const db = openMigratedDb(join(dataDir, "nimbus.db"));
  const ctx: DiagnosticsRpcContext = {
    dataDir,
    configDir: dataDir,
    consent: { pendingCount: () => 0 } as never,
    gatewayVersion: "0.0.0-test",
    startedAtMs: Date.now() - 5000,
    localIndex: new LocalIndex(db),
  };
  return { ctx, db };
}

function rmTmp(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 0, retryDelay: 0 });
  } catch {
    /* best-effort: a pinned handle must not block the test */
  }
}

const EMPTY: VaultRecoveryDiag = {
  unreadableKeys: [],
  connectors: [],
  authTargets: [],
  recoveryCommands: [],
  reenterKeys: [],
  reinstallPublishers: [],
  reinstallKeys: [],
  regenerated: [],
};

describe("buildVaultRecoveryDiag", () => {
  test("no ledger → undefined; empty ledger → all lists empty", () => {
    expect(buildVaultRecoveryDiag(undefined)).toBeUndefined();
    expect(buildVaultRecoveryDiag(createUnreadableLedger())).toEqual(EMPTY);
  });

  test("a retired connector's key, ledgered on a first read, gets no doctor line", () => {
    const ledger = createUnreadableLedger();
    ledger.record("google_photos.oauth");
    expect(buildVaultRecoveryDiag(ledger)).toEqual(EMPTY);
  });

  test("owner, reinstall and pending regenerate keys are sorted into their lists", () => {
    const ledger = createUnreadableLedger();
    ledger.record("openai.api_key");
    ledger.record("github.pat");
    ledger.record("extension.publisher_key.acme");
    ledger.record("extension.publisher_keyfp.ab12cd.beta-pub");
    // A gateway-own key recorded by a `get` after boot: its feature regenerates it, so it never
    // holds doctor at [fail].
    ledger.record(POLICY_SIGNING_PRIVKEY);
    ledger.markRegenerated("share");
    ledger.markRegenerated("backup");

    expect(buildVaultRecoveryDiag(ledger)).toEqual({
      unreadableKeys: [
        "extension.publisher_key.acme",
        "extension.publisher_keyfp.ab12cd.beta-pub",
        "github.pat",
        "openai.api_key",
      ],
      connectors: ["github", "github_actions", "github_billing", "github_security", "supply_chain"],
      authTargets: ["github"],
      recoveryCommands: ["nimbus connector auth github"],
      reenterKeys: ["openai.api_key"],
      reinstallPublishers: ["acme", "beta-pub"],
      reinstallKeys: ["extension.publisher_key.acme", "extension.publisher_keyfp.ab12cd.beta-pub"],
      regenerated: ["share signing key", "backup recovery phrase"],
    });
  });

  test("a scheduler-marked derived connector is listed", () => {
    const ledger = createUnreadableLedger();
    ledger.record("aws.access_key_id");
    ledger.markConnector("athena", ["aws.access_key_id"]);
    const diag = buildVaultRecoveryDiag(ledger);
    // athena reads the aws keys but the manifest gives it none: only the scheduler's mark names it.
    expect(diag?.connectors).toEqual(["athena", "aws"]);
    expect(diag?.unreadableKeys).toEqual(["aws.access_key_id"]);
    expect(diag?.reenterKeys).toEqual([]);
  });
});

describe("diag.snapshot vaultRecovery", () => {
  test("dispatchDiagnosticsRpc diag.snapshot carries vaultRecovery", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-vault-rec-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const ledger = createUnreadableLedger();
        ledger.record("github.pat");
        const r = await dispatchDiagnosticsRpc("diag.snapshot", null, {
          ...ctx,
          vaultLedger: ledger,
        });
        expect(r.kind).toBe("hit");
        const v = (r as { value: { vaultRecovery?: VaultRecoveryDiag } }).value;
        expect(v.vaultRecovery).toEqual({
          ...EMPTY,
          unreadableKeys: ["github.pat"],
          connectors: [
            "github",
            "github_actions",
            "github_billing",
            "github_security",
            "supply_chain",
          ],
          authTargets: ["github"],
          recoveryCommands: ["nimbus connector auth github"],
        });
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  test("no ledger → the field is absent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-vault-rec2-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const r = await dispatchDiagnosticsRpc("diag.snapshot", null, ctx);
        const v = (r as { value: Record<string, unknown> }).value;
        expect(Object.hasOwn(v, "vaultRecovery")).toBe(false);
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });
});

describe("buildVaultRecoveryDiag recovery commands", () => {
  test("a team-pinned key and an extension credential get their own commands, not a sign-in", () => {
    const ledger = createUnreadableLedger();
    ledger.record("teamvault.prod.snowflake.password");
    ledger.markConnector("snowflake", ["teamvault.prod.snowflake.password"]);
    ledger.record("ext.ext_reader.token");
    ledger.markConnector("ext_reader", ["ext.ext_reader.token"]);
    const diag = buildVaultRecoveryDiag(ledger);
    expect(diag?.recoveryCommands).toEqual([
      "nimbus extension credential set <extension id> token (nimbus extension list names the id)",
      "nimbus team vault put prod snowflake --secret snowflake.password=<value>",
    ]);
    expect(diag?.authTargets).toEqual([]);
    expect(diag?.reenterKeys).toEqual([]);
  });
});
