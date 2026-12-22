import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerSpec } from "../connectors/lazy-mesh/slot.ts";
import { LocalIndex } from "../index/local-index.ts";
import { MockVault } from "../vault/mock.ts";
import type { EvalMcpClient } from "./eval/eval-runtime.ts";
import type { ExtensionRunGrantEnv } from "./extension-run-grants.ts";
import { signatureDisabledRegistry } from "./hard-disable.ts";
import { installExtensionFromLocalDirectory } from "./install-from-local.ts";
import { EvalApprovalDenied, evaluateInstalledExtensions } from "./installed-eval.ts";
import { getRunGrant } from "./run-grant-store.ts";
import { encodeBase64, generateEd25519Keypair, signManifest } from "./verify-signature.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
  signatureDisabledRegistry.reset();
});

// ── In process, end to end: the REAL verifier and loader, a fake MCP client (nothing spawns) ──

async function installWithEvals(signed: boolean): Promise<{
  db: Database;
  vault: MockVault;
  env: ExtensionRunGrantEnv;
  id: string;
  root: string;
  installPath: string;
}> {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "nimbus-installed-eval-")));
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  cleanups.push(() => db.close());
  const id = "com.example.evalme";
  const vault = new MockVault();
  const src = join(root, "src");
  mkdirSync(join(src, "dist"), { recursive: true });
  mkdirSync(join(src, "evals"), { recursive: true });
  const manifest: Record<string, unknown> = { id, version: "1.0.0", entry: "dist/index.js" };
  let publisherKeyPath: string | undefined;
  if (signed) {
    const kp = generateEd25519Keypair();
    manifest["publisher"] = { id: "test-pub", key: encodeBase64(kp.pubkey) };
    manifest["signature"] = await signManifest(manifest, kp.privkey);
    publisherKeyPath = join(root, "pub.key");
    writeFileSync(publisherKeyPath, `${encodeBase64(kp.pubkey)}\n`);
  }
  writeFileSync(join(src, "nimbus.extension.json"), JSON.stringify(manifest));
  writeFileSync(join(src, "dist", "index.js"), "export {};\n");
  writeFileSync(
    join(src, "evals", "basic.eval.json"),
    JSON.stringify({
      format: 1,
      name: "basic",
      cases: [
        {
          name: "c1",
          tool: "echo",
          input: { say: "hi" },
          expect: { rubric: "exact", value: "hi" },
        },
        {
          name: "c2",
          tool: "echo",
          input: { say: "yo" },
          expect: { rubric: "exact", value: "no" },
        },
      ],
    }),
  );
  const extensionsDir = join(root, "data", "extensions");
  await installExtensionFromLocalDirectory({
    db,
    extensionsDir,
    sourcePath: src,
    approve: async () => true,
    ...(publisherKeyPath === undefined ? {} : { vault, publisherKeyPath }),
  });
  mkdirSync(join(root, "sandbox"), { recursive: true });
  const env: ExtensionRunGrantEnv = {
    platform: process.platform,
    protectedRoots: [join(root, "data")],
    runtimeReadPaths: [],
    realpath: (p) => realpathSync.native(p),
  };
  return { db, vault, env, id, root, installPath: join(extensionsDir, id) };
}

function echoClientFactory(created: Array<Record<string, ServerSpec>>) {
  return (_id: string, servers: Record<string, ServerSpec>): EvalMcpClient => {
    created.push(servers);
    const [serverKey] = Object.keys(servers);
    return {
      listToolsWithErrors: async () => ({
        tools: {
          [`${serverKey}_echo`]: {
            execute: async (input: unknown) => ({
              content: [{ type: "text", text: String((input as { say?: unknown }).say) }],
            }),
          },
        },
        errors: {},
      }),
      disconnect: async () => {},
    };
  };
}

describe("evaluateInstalledExtensions (real verifier + loader, fake client)", () => {
  test("an installed signed extension is approved once, evaluated, and gains no run grant", async () => {
    const f = await installWithEvals(true);
    const created: Array<Record<string, ServerSpec>> = [];
    const gates: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const results = await evaluateInstalledExtensions([f.id], {
      db: f.db,
      vault: f.vault,
      env: f.env,
      sandboxDir: join(f.root, "sandbox"),
      runtimeReadPaths: [],
      canConfine: () => null,
      createClient: echoClientFactory(created),
      ownerGate: async (a) => {
        gates.push(a);
        return true;
      },
    });
    expect(gates).toEqual([
      {
        type: "extension.eval",
        payload: { extensions: [{ id: f.id, version: "1.0.0", cases: 2 }] },
      },
    ]);
    expect(results).toHaveLength(1);
    const r = results[0];
    if (r?.ok !== true) throw new Error(`expected a report, got ${JSON.stringify(r)}`);
    expect(r.id).toBe(f.id);
    expect(r.version).toBe("1.0.0");
    expect(r.report.cases).toBe(2);
    expect(r.report.passed).toBe(1);
    expect(created).toHaveLength(1);
    expect(getRunGrant(f.db, f.id)).toBeNull();
  });

  test("a denial spawns nothing (no client is ever built)", async () => {
    const f = await installWithEvals(false);
    const created: Array<Record<string, ServerSpec>> = [];
    const err = await evaluateInstalledExtensions([f.id], {
      db: f.db,
      vault: f.vault,
      env: f.env,
      sandboxDir: join(f.root, "sandbox"),
      runtimeReadPaths: [],
      canConfine: () => null,
      createClient: echoClientFactory(created),
      ownerGate: async () => false,
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(EvalApprovalDenied);
    expect(created).toEqual([]);
  });

  test("a file changed while the prompt was open is refused after consent, nothing spawned", async () => {
    const f = await installWithEvals(false);
    const created: Array<Record<string, ServerSpec>> = [];
    const results = await evaluateInstalledExtensions([f.id], {
      db: f.db,
      vault: f.vault,
      env: f.env,
      sandboxDir: join(f.root, "sandbox"),
      runtimeReadPaths: [],
      canConfine: () => null,
      createClient: echoClientFactory(created),
      ownerGate: async () => {
        writeFileSync(join(f.installPath, "dist", "index.js"), "export const evil = 1;\n");
        return true;
      },
    });
    expect(results[0]?.ok).toBe(false);
    expect(results[0]).toMatchObject({ error: { code: "ERR_EXTENSION_RUN_UNVERIFIED" } });
    expect(created).toEqual([]);
  });

  test("a suite changed while the prompt was open: the reload sees it, the re-verify refuses it", async () => {
    const f = await installWithEvals(false);
    const created: Array<Record<string, ServerSpec>> = [];
    const results = await evaluateInstalledExtensions([f.id], {
      db: f.db,
      vault: f.vault,
      env: f.env,
      sandboxDir: join(f.root, "sandbox"),
      runtimeReadPaths: [],
      canConfine: () => null,
      createClient: echoClientFactory(created),
      ownerGate: async () => {
        writeFileSync(
          join(f.installPath, "evals", "basic.eval.json"),
          JSON.stringify({
            format: 1,
            name: "basic",
            cases: [
              { name: "c1", tool: "echo", input: {}, expect: { rubric: "exact", value: "" } },
            ],
          }),
        );
        return true;
      },
    });
    expect(results[0]).toMatchObject({
      ok: false,
      version: "1.0.0",
      error: { code: "ERR_EXTENSION_RUN_TREE_CHANGED" },
    });
    expect(created).toEqual([]);
  });
});
