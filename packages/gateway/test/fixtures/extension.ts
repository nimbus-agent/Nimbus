import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { insertExtensionRow } from "../../src/automation/extension-store.ts";
import { encodeBase64, signManifest } from "../../src/extensions/verify-signature.ts";
import { CURRENT_SCHEMA_VERSION } from "../../src/index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../src/index/migrations/runner.ts";
import { rmDirWithRetry } from "../helpers/rm-dir-with-retry.ts";

function sha256HexOfBytes(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

const testDirs: string[] = [];

/** A temp directory that `cleanupExtensionTestDirs` removes. */
export function makeExtensionTestDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  testDirs.push(dir);
  return dir;
}

/**
 * Removes every directory this fixture made. Call it from `afterEach`, where Bun reports a throw
 * beside the test's own failure. Each directory is tried (with retries) before the ones that could
 * not be removed are reported, once.
 */
export function cleanupExtensionTestDirs(): void {
  const failures: unknown[] = [];
  for (const dir of testDirs.splice(0)) {
    try {
      rmDirWithRetry(dir);
    } catch (e) {
      failures.push(e);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `test directories left behind: ${failures.join("; ")}`);
  }
}

/**
 * `extensionsDir` sits inside its own temp root, because the version store is its SIBLING
 * (`extensionVersionsRoot`): directly under the OS temp dir, every test would share one store.
 */
export function setupFreshExtensionDb(): { db: Database; extensionsDir: string } {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  const extensionsDir = join(makeExtensionTestDir("nimbus-ext-test-"), "extensions");
  mkdirSync(extensionsDir);
  return { db, extensionsDir };
}

export async function stageSignedExtensionOnDisk(opts: {
  db: Database;
  extensionsDir: string;
  publisherId: string;
  pubkey: Uint8Array;
  privkey?: Uint8Array;
  extensionId?: string;
  version?: string;
}): Promise<string> {
  const id = opts.extensionId ?? `ext-${opts.publisherId}`;
  const version = opts.version ?? "1.0.0";
  const dir = join(opts.extensionsDir, id);
  mkdirSync(join(dir, "dist"), { recursive: true });
  const baseManifest = {
    id,
    version,
    permissions: {},
    publisher: { id: opts.publisherId, key: encodeBase64(opts.pubkey) },
  };
  let signature: string;
  if (opts.privkey === undefined) {
    signature = `${"A".repeat(86)}==`;
  } else {
    signature = await signManifest(baseManifest, opts.privkey);
  }
  const manifest = { ...baseManifest, signature };
  const manifestPath = join(dir, "nimbus.extension.json");
  const manifestBytes = Buffer.from(JSON.stringify(manifest), "utf8");
  writeFileSync(manifestPath, manifestBytes);
  const entryPath = join(dir, "dist", "index.js");
  const entryText = "export default {};";
  writeFileSync(entryPath, entryText);
  const entryBytes = Buffer.from(entryText, "utf8");
  insertExtensionRow(opts.db, {
    id,
    version,
    install_path: dir,
    manifest_hash: sha256HexOfBytes(manifestBytes),
    entry_hash: sha256HexOfBytes(entryBytes),
    enabled: 1,
    installed_at: Date.now(),
    last_verified_at: Date.now(),
  });
  return dir;
}
