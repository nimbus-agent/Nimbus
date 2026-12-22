import { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalIndex } from "../../index/local-index.ts";
import { MockVault } from "../../vault/mock.ts";
import type { ExtensionRunGrantEnv } from "../extension-run-grants.ts";
import { installExtensionFromLocalDirectory } from "../install-from-local.ts";
import { encodeBase64, generateEd25519Keypair, signManifest } from "../verify-signature.ts";
export type Asked = { type: string; payload: Record<string, unknown> };

export const gateThat = (answer: boolean, seen: Asked[]) => async (a: Asked) => {
  seen.push(a);
  return answer;
};

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupApproveRunTests() {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const c of cleanups.splice(0).reverse()) c();
  });

  /**
   * Installs a real extension into a fresh temp root. `<root>/outside` and `<root>/data` exist before
   * the manifest is written, so `manifest(root)` can declare grants naming them.
   */
  async function setup(
    opts: {
      id?: string;
      manifest?: (root: string) => Record<string, unknown>;
      signed?: boolean;
    } = {},
  ): Promise<{
    db: Database;
    root: string;
    installPath: string;
    env: ExtensionRunGrantEnv;
    publisherKey?: string;
  }> {
    const id = opts.id ?? "com.example.run";
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "nimbus-approve-run-")));
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    cleanups.push(() => db.close());
    mkdirSync(join(root, "outside"), { recursive: true });
    mkdirSync(join(root, "data"), { recursive: true });
    const src = join(root, "src");
    mkdirSync(join(src, "dist"), { recursive: true });
    const manifest: Record<string, unknown> = {
      id,
      version: "1.0.0",
      entry: "dist/index.js",
      ...(opts.manifest?.(root) ?? {}),
    };
    let publisherKey: string | undefined;
    let publisherKeyPath: string | undefined;
    if (opts.signed === true) {
      const kp = generateEd25519Keypair();
      publisherKey = encodeBase64(kp.pubkey);
      manifest["publisher"] = { id: "test-pub", key: publisherKey };
      manifest["signature"] = await signManifest(manifest, kp.privkey);
      publisherKeyPath = join(root, "pub.key");
      writeFileSync(publisherKeyPath, `${publisherKey}\n`);
    }
    writeFileSync(join(src, "nimbus.extension.json"), JSON.stringify(manifest));
    writeFileSync(join(src, "dist", "index.js"), "export {};\n");
    const extensionsDir = join(root, "data", "extensions");
    await installExtensionFromLocalDirectory({
      db,
      extensionsDir,
      sourcePath: src,
      approve: async () => true,
      ...(publisherKeyPath === undefined ? {} : { vault: new MockVault(), publisherKeyPath }),
    });
    const env: ExtensionRunGrantEnv = {
      platform: process.platform,
      protectedRoots: [join(root, "data"), join(root, "config")],
      runtimeReadPaths: [join(root, "bun-bin")],
      realpath: (p) => realpathSync.native(p),
    };
    return {
      db,
      root,
      installPath: join(extensionsDir, id),
      env,
      ...(publisherKey === undefined ? {} : { publisherKey }),
    };
  }

  return { cleanups, setup };
}
