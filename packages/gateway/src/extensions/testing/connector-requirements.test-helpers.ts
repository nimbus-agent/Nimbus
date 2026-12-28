import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmDirWithRetry } from "../../../test/helpers/rm-dir-with-retry.ts";
import { insertExtensionRow } from "../../automation/extension-store.ts";
import { CONNECTOR_VAULT_SECRET_KEYS } from "../../connectors/connector-secrets-manifest.ts";
import { dbRun } from "../../db/write.ts";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { MockVault } from "../../vault/mock.ts";
import type { ContinuityEntry } from "../continuity/continuity-table.ts";
import { resolveRunCredentials, serializeRunCredentials } from "../extension-credentials.ts";
import { upsertRunGrant } from "../run-grant-store.ts";

export const KEY = `${"A".repeat(43)}=`;
export const FP = "fp-test-root";
export const EXT = "com.test.legacyx";
export const LEGACYX: ContinuityEntry = {
  legacyServiceId: "legacyx",
  extensionId: EXT,
  publisherKey: KEY,
  sourceRootFingerprint: FP,
  // audit-ignore-next-line D11-vault-key (test continuity entry's legacy key)
  credentials: { token: "legacyx.token" },
  expectedPermissions: { network: [], read: [], write: [] },
  itemTypes: [],
};
export const TABLE = [LEGACYX];

export function firstKey(id: keyof typeof CONNECTOR_VAULT_SECRET_KEYS): string {
  const k = CONNECTOR_VAULT_SECRET_KEYS[id][0];
  if (k === undefined) throw new Error(`${id} has no vault key`);
  return k;
}

export const CODE_ID = "ext_com_test_legacyx";
/** `token` is mapped by the binding (legacy key); `api_key` is not, so it gets the extension's own key. */
export const DECLARED = { token: { env: "LEGACYX_TOKEN" }, api_key: { env: "LEGACYX_API_KEY" } };
// audit-ignore-next-line D11-vault-key (the extension's own key the real writer derives)
export const OWN_API_KEY = "ext.ext_com_test_legacyx.api_key";

export const one = (connectors: string[], extensionId = "com.a") => [{ extensionId, connectors }];

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupConnectorRequirementsTests() {
  let db: Database;

  let vault: MockVault;

  let tmp: string;

  beforeEach(() => {
    db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    vault = new MockVault();
    tmp = mkdtempSync(join(tmpdir(), "nimbus-conn-req-"));
  });

  afterEach(() => {
    db.close();
    rmDirWithRetry(tmp);
  });

  function synced(id: string): void {
    dbRun(db, "INSERT INTO sync_state (connector_id, last_sync_at) VALUES (?, ?)", [id, 1_000]);
  }

  /** Installs a row for `EXT` whose on-disk manifest is readable (or not) and binds `LEGACYX`. */
  function installOwner(opts: { readable?: boolean } = {}): void {
    const dir = join(tmp, "ext");
    mkdirSync(dir, { recursive: true });
    const bytes = JSON.stringify({
      id: EXT,
      version: "1.0.0",
      entry: "dist/index.js",
      publisher: { id: "test-pub", key: KEY },
      // Shape only: reading the installed manifest checks its hash, not its signature.
      signature: `${"A".repeat(86)}==`,
      credentials: DECLARED,
    });
    if (opts.readable !== false) writeFileSync(join(dir, "nimbus.extension.json"), bytes);
    insertExtensionRow(db, {
      id: EXT,
      version: "1.0.0",
      install_path: dir,
      manifest_hash: createHash("sha256").update(bytes).digest("hex"),
      entry_hash: "e",
      installed_at: 1,
      last_verified_at: 1,
    });
    dbRun(db, "UPDATE extension SET source_root_fingerprint = ?, tree_digest = ? WHERE id = ?", [
      FP,
      "d",
      EXT,
    ]);
  }

  /** A run grant whose credentials come from the real writer, unless `credentialsJson` overrides them. */
  function grantOwner(credentialsJson?: string): void {
    upsertRunGrant(db, {
      extension_id: EXT,
      service_id: CODE_ID,
      version: "1.0.0",
      tree_digest: "d",
      permissions_json: "{}",
      model_access: 0,
      approved_at: 1,
      credentials_json:
        credentialsJson ??
        serializeRunCredentials(resolveRunCredentials({ credentials: DECLARED }, CODE_ID, LEGACYX)),
    });
  }

  return {
    get db() {
      return db;
    },
    get vault() {
      return vault;
    },
    get tmp() {
      return tmp;
    },
    synced,
    installOwner,
    grantOwner,
  };
}
