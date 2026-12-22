import { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { MockVault } from "../../vault/mock.ts";
import { createAutoUpdateRuntime } from "../auto-update-init.ts";
import {
  buildTestRegistry,
  type TestVersion,
} from "../registry/__fixtures__/build-test-registry.ts";
import { installFromRegistry } from "../registry/install-from-registry.ts";
import type { RegistryFetchDeps } from "../registry/registry-fetch.ts";
import { insertRegistry } from "../registry/registry-store.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function freshDb(): Database {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  return db;
}

/** Registry fetch deps with no network at all: a remote registry request fails loudly. */
export const NO_NETWORK: Omit<RegistryFetchDeps, "db"> = {
  fetchFn: () => Promise.reject(new Error("no network in this test")),
  enforceAirGap: () => false,
  now: () => Date.now(),
  production: false,
  // Neutral test default: never reach the real official registry host.
  builtin: null,
};

export function baseOpts(db: Database, extensionsDir: string, dataDir: string) {
  return {
    db,
    vault: new MockVault(),
    extensionsDir,
    dataDir,
    fetch: NO_NETWORK,
    intervalHours: 24,
  };
}

export const ID = "com.example.tool";

/** The state and hooks each file's "auto-update-init: registry-sourced detect and apply" block starts with. Call it once, first in the block. */
export function setupRegistrySourced() {
  let tmpRoot: string;

  let db: Database;

  afterEach(() => {
    db.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  /** Installs 1.0.0 from a local registry that also carries 1.2.0, and builds the runtime. */
  async function installedFromRegistry(
    versions: TestVersion[] = [{ version: "1.0.0" }, { version: "1.2.0" }],
  ) {
    tmpRoot = mkdtempSync(join(tmpdir(), "nimbus-au-init-reg-"));
    db = freshDb();
    const regDir = join(tmpRoot, "registry");
    const extensionsDir = join(tmpRoot, "extensions");
    const reg = await buildTestRegistry(regDir, { id: ID, versions });
    insertRegistry(db, {
      name: "main",
      url: regDir,
      rootKey: reg.rootKey,
      rootFingerprint: publisherKeyFingerprint(reg.rootKey),
      lastSequence: 0,
      lastGeneratedAt: "2026-10-01T00:00:00Z",
      addedAt: 1,
      lastIndexSha256: null,
    });
    const vault = new MockVault();
    await installFromRegistry(
      { db, extensionsDir, vault, fetch: NO_NETWORK, approve: async () => true },
      { id: ID, version: "1.0.0" },
    );
    const runtime = createAutoUpdateRuntime({
      ...baseOpts(db, extensionsDir, join(tmpRoot, "data")),
      vault,
    });
    return { runtime, regDir, extensionsDir, vault };
  }

  function installedVersion(): string {
    return (db.query("SELECT version FROM extension WHERE id = ?").get(ID) as { version: string })
      .version;
  }

  return {
    get db() {
      return db;
    },
    installedFromRegistry,
    installedVersion,
  };
}
