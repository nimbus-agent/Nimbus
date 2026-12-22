import { Database } from "bun:sqlite";
import { afterEach, expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { insertExtensionRow } from "../../automation/extension-store.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { MockVault } from "../../vault/mock.ts";
import { approveExtensionRun } from "../approve-run.ts";
import type { ExtensionRunGrantEnv } from "../extension-run-grants.ts";
import { serializeRunGrants } from "../extension-run-grants.ts";
import { signatureDisabledRegistry } from "../hard-disable.ts";
import { installExtensionFromLocalDirectory } from "../install-from-local.ts";
import { ExtensionRunGrantError, type ExtensionRunGrantErrorCode } from "../run-grant-error.ts";
import { upsertRunGrant } from "../run-grant-store.ts";
import { computeExtensionTreeDigest } from "../tree-digest.ts";
import { encodeBase64, generateEd25519Keypair, signManifest } from "../verify-signature.ts";

export type Fixture = {
  db: Database;
  root: string;
  installPath: string;
  env: ExtensionRunGrantEnv;
  vault: MockVault;
  id: string;
};

export function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function expectCode(
  p: Promise<unknown>,
  code: ExtensionRunGrantErrorCode,
  message?: RegExp,
): Promise<void> {
  let caught: unknown;
  try {
    await p;
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(ExtensionRunGrantError);
  expect((caught as ExtensionRunGrantError).code).toBe(code);
  if (message !== undefined) expect((caught as ExtensionRunGrantError).message).toMatch(message);
}

export const deps = (f: Fixture) => ({ db: f.db, vault: f.vault, env: f.env });

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupVerifiedExtensionTests() {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const c of cleanups.splice(0).reverse()) c();
    signatureDisabledRegistry.reset();
  });

  function freshRoot(): { db: Database; root: string; env: ExtensionRunGrantEnv } {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "nimbus-verified-ext-")));
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    cleanups.push(() => db.close());
    mkdirSync(join(root, "outside"), { recursive: true });
    mkdirSync(join(root, "data"), { recursive: true });
    const env: ExtensionRunGrantEnv = {
      platform: process.platform,
      protectedRoots: [join(root, "data"), join(root, "config")],
      runtimeReadPaths: [join(root, "bun-bin")],
      realpath: (p) => realpathSync.native(p),
    };
    return { db, root, env };
  }

  /**
   * Installs a real extension through the installer and approves it through `approveExtensionRun`,
   * so the row and the grant are exactly what production writes. `signed` installs a publisher-signed
   * manifest with its key cached in the returned Vault.
   */
  async function setup(
    opts: {
      id?: string;
      manifest?: (root: string) => Record<string, unknown>;
      signed?: boolean;
      approve?: boolean;
    } = {},
  ): Promise<Fixture> {
    const id = opts.id ?? "com.example.spawn";
    const { db, root, env } = freshRoot();
    const vault = new MockVault();
    const src = join(root, "src");
    mkdirSync(join(src, "dist"), { recursive: true });
    const manifest: Record<string, unknown> = {
      id,
      version: "1.0.0",
      entry: "dist/index.js",
      ...(opts.manifest?.(root) ?? {}),
    };
    let publisherKeyPath: string | undefined;
    if (opts.signed === true) {
      const kp = generateEd25519Keypair();
      manifest["publisher"] = { id: "test-pub", key: encodeBase64(kp.pubkey) };
      manifest["signature"] = await signManifest(manifest, kp.privkey);
      publisherKeyPath = join(root, "pub.key");
      writeFileSync(publisherKeyPath, `${encodeBase64(kp.pubkey)}\n`);
    }
    writeFileSync(join(src, "nimbus.extension.json"), JSON.stringify(manifest));
    writeFileSync(join(src, "dist", "index.js"), "export {};\n");
    writeFileSync(join(src, "dist", "chunk.js"), "export const x = 1;\n");
    const extensionsDir = join(root, "data", "extensions");
    await installExtensionFromLocalDirectory({
      db,
      extensionsDir,
      sourcePath: src,
      approve: async () => true,
      ...(publisherKeyPath === undefined
        ? {}
        : {
            vault,
            publisherKeyPath,
          }),
    });
    if (opts.approve !== false) {
      await approveExtensionRun(id, {
        db,
        env,
        gate: async () => true,
        runtimeEnabled: true,
        now: () => 1,
      });
    }
    return { db, root, installPath: join(extensionsDir, id), env, vault, id };
  }

  /**
   * Writes an install dir and its row + grant by hand, bypassing the installer, for shapes the
   * installer itself refuses (an entry outside the tree, a publisher with no signature) or rows it
   * never writes (no tree digest). Every hash is computed over the real bytes, so only the property
   * under test is wrong.
   */
  function manualInstall(
    manifest: Record<string, unknown>,
    opts: { entryFile: (installPath: string, root: string) => string; noDigest?: boolean },
  ): Fixture {
    const { db, root, env } = freshRoot();
    const id = String(manifest["id"]);
    const installPath = join(root, "data", "extensions", id);
    mkdirSync(join(installPath, "dist"), { recursive: true });
    writeFileSync(join(installPath, "nimbus.extension.json"), JSON.stringify(manifest));
    const entryFile = opts.entryFile(installPath, root);
    mkdirSync(dirname(entryFile), { recursive: true });
    writeFileSync(entryFile, "export {};\n");
    const manifestBytes = readFileSync(join(installPath, "nimbus.extension.json"));
    const treeDigest = computeExtensionTreeDigest(installPath);
    insertExtensionRow(db, {
      id,
      version: String(manifest["version"]),
      install_path: installPath,
      manifest_hash: sha256Hex(manifestBytes),
      entry_hash: sha256Hex(readFileSync(entryFile)),
      installed_at: 1,
      last_verified_at: 1,
      tree_digest: opts.noDigest === true ? null : treeDigest,
    });
    // Hand-built manifests declare no permissions, so the approved grant is the empty one. Not
    // parsed here: some of these manifests are ones the parser itself refuses.
    upsertRunGrant(db, {
      extension_id: id,
      service_id: `ext_${id.replaceAll(".", "_")}`,
      version: String(manifest["version"]),
      tree_digest: treeDigest,
      permissions_json: serializeRunGrants({ network: [], read: [], write: [] }),
      model_access: 0,
      approved_at: 1,
      credentials_json: "{}",
    });
    return { db, root, installPath, env, vault: new MockVault(), id };
  }

  return { cleanups, setup, manualInstall };
}
