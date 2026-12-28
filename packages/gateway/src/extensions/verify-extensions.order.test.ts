/** The startup pass runs hash, then signature, then dependency checks; each one sees what the last disabled. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import pino from "pino";
import {
  cleanupExtensionTestDirs,
  setupFreshExtensionDb,
  stageSignedExtensionOnDisk,
} from "../../test/fixtures/extension.ts";
import { listExtensions } from "../automation/extension-store.ts";
import { dbRun } from "../db/write.ts";
import { MockVault } from "../vault/mock.ts";
import { signatureDisabledRegistry } from "./hard-disable.ts";
import {
  _resetMissingDependencyRegistry,
  missingDependencyRegistry,
} from "./missing-dependency-registry.ts";
import { writePublisherKey } from "./publisher-keys.ts";
import { verifyExtensionsBestEffort } from "./verify-extensions.ts";
import { generateEd25519Keypair } from "./verify-signature.ts";

const logger = pino({ level: "silent" });

afterEach(cleanupExtensionTestDirs);

beforeEach(() => {
  signatureDisabledRegistry.reset();
  _resetMissingDependencyRegistry();
});

async function stage(ids: readonly string[]) {
  const { db, extensionsDir } = setupFreshExtensionDb();
  const paths = new Map<string, string>();
  const keys = new Map<string, Uint8Array>();
  for (const id of ids) {
    const { privkey, pubkey } = generateEd25519Keypair();
    keys.set(id, pubkey);
    paths.set(
      id,
      await stageSignedExtensionOnDisk({
        db,
        extensionsDir,
        publisherId: `pub-${id}`,
        pubkey,
        privkey,
        extensionId: id,
      }),
    );
  }
  return { db, paths, keys };
}

const enabled = (db: Parameters<typeof listExtensions>[0]) =>
  listExtensions(db)
    .filter((r) => r.enabled === 1)
    .map((r) => r.id);

describe("startup verification order", () => {
  test("a dependency the signature pass disables marks its dependent missing in the same startup", async () => {
    const { db, keys } = await stage(["ext-app", "ext-lib"]);
    const vault = new MockVault();
    // Only the dependent's key is in the Vault, so the dependency fails its signature check.
    await writePublisherKey(vault, "pub-ext-app", keys.get("ext-app") as Uint8Array);
    dbRun(
      db,
      `INSERT INTO extension_dependency (extension_id, depends_on_id, range, created_at)
       VALUES ('ext-app', 'ext-lib', '*', 1)`,
    );

    await verifyExtensionsBestEffort(db, logger, undefined, { vault });

    expect(signatureDisabledRegistry.reasonFor("ext-lib")).toBe("publisher_key_missing");
    expect(missingDependencyRegistry.reasonFor("ext-app")?.missingDepId).toBe("ext-lib");
    expect(enabled(db)).toEqual(["ext-app"]);
  });

  test("a row the hash check disables is never signature-checked", async () => {
    const { db, paths } = await stage(["ext-changed"]);
    // The manifest stays valid and signed, and its key is not in the Vault: a signature pass that
    // ran first would count this row and record `publisher_key_missing`.
    writeFileSync(join(paths.get("ext-changed") as string, "dist", "index.js"), "changed");

    await verifyExtensionsBestEffort(db, logger, undefined, { vault: new MockVault() });

    expect(enabled(db)).toEqual([]);
    expect(signatureDisabledRegistry.count()).toBe(0);
    const audit = db
      .query(
        "SELECT action_json FROM audit_log WHERE action_type = 'extension.startup_verification'",
      )
      .get() as { action_json: string };
    expect(JSON.parse(audit.action_json)).toMatchObject({
      signatures_checked: 0,
      hard_disabled: 0,
    });
  });
});
