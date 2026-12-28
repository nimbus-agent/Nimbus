import type { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import os from "node:os";
import { join } from "node:path";
import pino from "pino";
import { insertExtensionRow } from "../../automation/extension-store.ts";
import { createExtensionCredentialsResolver } from "../../connectors/extension-sync/extension-identity.ts";
import { dbRun } from "../../db/write.ts";
import type { ContinuityEntry } from "../../extensions/continuity/continuity-table.ts";
import type { ExtensionManifest } from "../../extensions/manifest.ts";
import { upsertRunGrant } from "../../extensions/run-grant-store.ts";
import { ProviderRateLimiter } from "../../sync/rate-limiter.ts";
import { SyncScheduler } from "../../sync/scheduler.ts";
import { unboundSyncCapabilities } from "../../sync/sync-capabilities.ts";
import type { SyncRuntimeContext } from "../../sync/types.ts";
import { createMemoryVault, openMemoryIndexDatabase } from "../../testing/bun-test-support.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import type { ExtensionSyncRegistrarDeps } from "../register-extension-sync.ts";

const KEY = `${"A".repeat(43)}=`;
export const OFFICIAL_FP = "fp-official-root";
export const EXT_ID = "com.nimbus.readwise";
export const CODE_ID = "ext_com_nimbus_readwise";

const READWISE: ContinuityEntry = {
  legacyServiceId: "readwise",
  extensionId: EXT_ID,
  publisherKey: KEY,
  sourceRootFingerprint: OFFICIAL_FP,
  credentials: { token: "readwise.token" },
  expectedPermissions: { network: ["readwise.io"], read: [], write: [] },
  itemTypes: ["highlight", "book"],
};
export const TABLE = [READWISE];

export function manifest(over: Partial<ExtensionManifest> = {}): ExtensionManifest {
  return {
    id: EXT_ID,
    version: "1.0.0",
    permissions: { network: ["readwise.io"], filesystem: { read: [], write: [] } },
    publisher: { id: "nimbus", key: KEY },
    updateChannel: "stable",
    credentials: { token: { env: "READWISE_TOKEN" } },
    sync: { contract: "1", intervalSeconds: 300, itemTypes: ["highlight", "book"] },
    ...over,
  };
}

export function approve(db: Database, version: string, digest: string): void {
  upsertRunGrant(db, {
    extension_id: EXT_ID,
    service_id: CODE_ID,
    version,
    tree_digest: digest,
    permissions_json: JSON.stringify({ network: ["readwise.io"], read: [], write: [] }),
    model_access: 0,
    approved_at: 1,
    credentials_json: JSON.stringify({
      token: { env: "READWISE_TOKEN", vaultKey: "readwise.token" },
    }),
  });
}

export function runtimeCtx(db: Database, vault: NimbusVault): SyncRuntimeContext {
  return {
    ...unboundSyncCapabilities(),
    db,
    vault,
    logger: pino({ level: "silent" }),
    rateLimiter: new ProviderRateLimiter(),
    sandboxCwd: os.tmpdir(),
    credentialFor: () => ({ credential: "personal" }),
    runTeamList: async () => [],
    depth: "full",
    extensionCredentialsFor: createExtensionCredentialsResolver(db, TABLE, () => manifest()),
  };
}

export interface Harness {
  db: Database;
  vault: NimbusVault;
  sched: SyncScheduler;
  egress: Array<{ destination: string; sourceType: string; method: string }>;
  meshCalls: string[];
  confineCalls: string[];
  warnings: unknown[];
  deps: ExtensionSyncRegistrarDeps;
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupRegisterExtensionSyncTests() {
  const openDbs: Database[] = [];

  const scheds: SyncScheduler[] = [];

  afterEach(async () => {
    for (const s of scheds.splice(0)) await s.stop();
    for (const db of openDbs.splice(0)) db.close();
  });

  /** An installed, enabled extension with a live grant; bound to `readwise` unless `fingerprint` differs. */
  function seed(opts: { fingerprint?: string | null } = {}): Database {
    const db = openMemoryIndexDatabase();
    openDbs.push(db);
    insertExtensionRow(db, {
      id: EXT_ID,
      version: "1.0.0",
      install_path: join(process.cwd(), "nowhere"),
      manifest_hash: "h",
      entry_hash: "e",
      installed_at: 1,
      last_verified_at: 1,
      tree_digest: "d",
    });
    dbRun(db, "UPDATE extension SET source_root_fingerprint = ? WHERE id = ?", [
      opts.fingerprint === undefined ? OFFICIAL_FP : opts.fingerprint,
      EXT_ID,
    ]);
    approve(db, "1.0.0", "d");
    return db;
  }

  function harness(
    db: Database,
    over: Partial<ExtensionSyncRegistrarDeps> = {},
    readManifest: () => ExtensionManifest | undefined = () => manifest(),
  ): Harness {
    const vault = createMemoryVault();
    const egress: Array<{ destination: string; sourceType: string; method: string }> = [];
    const sched = new SyncScheduler(runtimeCtx(db, vault), undefined, {
      appendSyncEgress: (r) => egress.push(r),
    });
    scheds.push(sched);
    const meshCalls: string[] = [];
    const confineCalls: string[] = [];
    const warnings: unknown[] = [];
    const deps: ExtensionSyncRegistrarDeps = {
      db,
      vault,
      scheduler: sched,
      mesh: {
        callExtensionSyncTool: async (codeServerId) => {
          meshCalls.push(codeServerId);
          return {
            status: "ok",
            items: [
              { type: "highlight", externalId: "1", title: "t", modifiedAt: 5, metadata: {} },
            ],
            cursor: null,
            hasMore: false,
          };
        },
      },
      sandbox: {
        canConfine: (p) => {
          confineCalls.push(p.id);
          return null;
        },
      },
      runtimeReadPaths: () => ["/runtime"],
      table: TABLE,
      readManifest,
      logger: { warn: (...a: unknown[]) => warnings.push(a) },
      ...over,
    };
    return { db, vault, sched, egress, meshCalls, confineCalls, warnings, deps };
  }

  return { openDbs, seed, harness };
}
