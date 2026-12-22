import { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionRunGrantEnv } from "../../extensions/extension-run-grants.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { type AutomationRpcExtensionMeshHandle, dispatchAutomationRpc } from "../automation-rpc.ts";

export function idleMesh(): AutomationRpcExtensionMeshHandle {
  return {
    stopExtensionClient: async () => {},
    isExtensionRunning: () => false,
    removeExtensionSandbox: async () => {},
  };
}

export type ListItem = {
  id: string;
  runState: string;
  runGrant: { serviceId: string } | null;
  verifiedPublisher?: unknown;
  publisher?: unknown;
};

export async function listed(db: Database): Promise<ListItem[]> {
  const out = (await dispatchAutomationRpc({ method: "extension.list", params: {}, db })) as {
    value: { extensions: ListItem[] };
  };
  return out.value.extensions;
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupAutomationRpcRunGrantTests() {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const c of cleanups.splice(0).reverse()) c();
  });

  async function installed(permissions?: (root: string) => Record<string, unknown>): Promise<{
    db: Database;
    installPath: string;
    env: ExtensionRunGrantEnv;
  }> {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "nimbus-rpc-run-grant-")));
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    cleanups.push(() => db.close());
    const src = join(root, "src");
    mkdirSync(join(src, "dist"), { recursive: true });
    writeFileSync(
      join(src, "nimbus.extension.json"),
      JSON.stringify({
        id: "rpc.run",
        version: "1.0.0",
        entry: "dist/index.js",
        ...(permissions === undefined ? {} : { permissions: permissions(root) }),
      }),
    );
    writeFileSync(join(src, "dist", "index.js"), "export {};\n");
    const extensionsDir = join(root, "data", "extensions");
    await dispatchAutomationRpc({
      method: "extension.install",
      params: { sourcePath: src },
      db,
      extensionsDir,
      ownerGate: async () => true,
    });
    return {
      db,
      installPath: join(extensionsDir, "rpc.run"),
      env: {
        platform: process.platform,
        protectedRoots: [join(root, "data")],
        runtimeReadPaths: [],
        realpath: (p) => realpathSync.native(p),
      },
    };
  }

  return { cleanups, installed };
}
