import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read } from "../../test/helpers/security-invariants.ts";
import { approveExtensionRun } from "../extensions/approve-run.ts";
import { createExtensionSlotSource } from "../extensions/extension-runtime.ts";
import { signatureDisabledRegistry } from "../extensions/hard-disable.ts";
import { installExtensionFromLocalDirectory } from "../extensions/install-from-local.ts";
import { ExtensionRunGrantError } from "../extensions/run-grant-error.ts";
import { readVerifiedExtensionForSpawn } from "../extensions/verified-extension.ts";
import { LocalIndex } from "../index/local-index.ts";
import { ROLE_SENTINELS } from "../platform/runtime-layout.ts";
import {
  HANDSHAKE_DECLARED_ENV,
  HANDSHAKE_LABEL_ENV,
  HANDSHAKE_REASON_FILE_ENV,
} from "../platform/sandbox/sandbox-policy.ts";
import { MockVault } from "../vault/mock.ts";

/*
 * I43 and the contract handshake: the declaration a spawn is wrapped with comes from the manifest
 * the verifier just verified (its step-4 parse — no second read), only through `prepareSpawn`, and
 * only for a manifest that declares `contractVersions`. A sibling of `i43-extension-spawn.test.ts`
 * (capped by the file-size ratchet). A real install and a real approval; nothing is spawned.
 */
describe("I43 — the contract handshake wraps only a verified declaring spawn", () => {
  const roots: string[] = [];
  const dbs: Database[] = [];
  afterEach(() => {
    for (const db of dbs.splice(0)) db.close();
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
    signatureDisabledRegistry.reset();
  });

  const ID = "com.example.i43hs";

  async function installAndApprove(contractVersions: readonly string[] | undefined) {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "nimbus-i43-hs-")));
    roots.push(root);
    const db = new Database(":memory:");
    dbs.push(db);
    LocalIndex.ensureSchema(db);
    mkdirSync(join(root, "data"), { recursive: true });
    const env = {
      platform: process.platform,
      protectedRoots: [join(root, "data"), join(root, "config")],
      runtimeReadPaths: [join(root, "bun-bin")],
      realpath: (p: string) => realpathSync.native(p),
    };
    const src = join(root, "src");
    mkdirSync(join(src, "dist"), { recursive: true });
    const manifest: Record<string, unknown> = {
      id: ID,
      version: "1.0.0",
      entry: "dist/index.js",
      permissions: { network: [], filesystem: { read: [], write: [] } },
      ...(contractVersions === undefined ? {} : { contractVersions }),
    };
    writeFileSync(join(src, "nimbus.extension.json"), JSON.stringify(manifest));
    writeFileSync(join(src, "dist", "index.js"), "export {};\n");
    const extensionsDir = join(root, "data", "extensions");
    await installExtensionFromLocalDirectory({
      db,
      extensionsDir,
      sourcePath: src,
      approve: async () => true,
    });
    await approveExtensionRun(ID, {
      db,
      env,
      gate: async () => true,
      runtimeEnabled: true,
      now: () => 1,
    });
    const vault = new MockVault();
    const reasonDir = join(root, "data", "extension-handshake");
    const source = createExtensionSlotSource({
      db,
      vault,
      env,
      sandboxDir: join(root, "sandbox"),
      observationDir: join(root, "data", "extension-observations"),
      handshakeReasonDir: reasonDir,
      runtimeReadPaths: () => [join(root, "bun-bin")],
      isConnectorAllowed: () => true,
    });
    return { db, vault, env, source, reasonDir, installPath: join(extensionsDir, ID) };
  }

  const SERVICE_ID = "ext_com_example_i43hs";

  test("a verified declaring manifest spawns the handshake role around the sandbox wrapper", async () => {
    const f = await installAndApprove(["1"]);
    const prepared = await f.source.prepareSpawn(SERVICE_ID);
    const handshakeAt = prepared.spec.args.indexOf(ROLE_SENTINELS.handshake);
    const sandboxAt = prepared.spec.args.indexOf(ROLE_SENTINELS.sandbox);
    expect(handshakeAt).toBeGreaterThan(-1);
    // The role sits OUTSIDE the sandbox wrapper: the wrapper is what it spawns.
    expect(sandboxAt).toBeGreaterThan(handshakeAt);
    expect(prepared.spec.env[HANDSHAKE_DECLARED_ENV]).toBe('["1"]');
    expect(prepared.spec.env[HANDSHAKE_LABEL_ENV]).toBe(ID);
    expect(dirname(prepared.spec.env[HANDSHAKE_REASON_FILE_ENV] ?? "")).toBe(f.reasonDir);
    expect(existsSync(f.reasonDir)).toBe(true);
    expect(typeof prepared.readHandshakeRefusal).toBe("function");
    prepared.discard();
  });

  test("a verified manifest that declares nothing spawns exactly as before", async () => {
    const f = await installAndApprove(undefined);
    const prepared = await f.source.prepareSpawn(SERVICE_ID);
    expect(prepared.spec.args).not.toContain(ROLE_SENTINELS.handshake);
    expect(prepared.spec.args).toContain(ROLE_SENTINELS.sandbox);
    for (const k of [HANDSHAKE_DECLARED_ENV, HANDSHAKE_LABEL_ENV, HANDSHAKE_REASON_FILE_ENV]) {
      expect(k in prepared.spec.env).toBe(false);
    }
    expect("readHandshakeRefusal" in prepared).toBe(false);
    prepared.discard();
  });

  test('an on-disk "contractVersions":["01"] refuses ERR_EXTENSION_RUN_UNVERIFIED', async () => {
    const f = await installAndApprove(["1"]);
    const manifestPath = join(f.installPath, "nimbus.extension.json");
    const m = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    writeFileSync(manifestPath, JSON.stringify({ ...m, contractVersions: ["01"] }));
    // The row's manifest hash follows the new bytes, so step 3's hash check passes and only the
    // manifest's own validation can refuse it.
    const hash = createHash("sha256").update(readFileSync(manifestPath)).digest("hex");
    f.db.run("UPDATE extension SET manifest_hash = ? WHERE id = ?", [hash, ID]);
    let caught: unknown;
    try {
      await readVerifiedExtensionForSpawn(ID, { db: f.db, vault: f.vault, env: f.env });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ExtensionRunGrantError);
    expect((caught as ExtensionRunGrantError).code).toBe("ERR_EXTENSION_RUN_UNVERIFIED");
    await expect(f.source.prepareSpawn(SERVICE_ID)).rejects.toMatchObject({
      code: "ERR_EXTENSION_RUN_UNVERIFIED",
    });
  });

  test("source pins: the declaration is the verifier's step-4 parse, wrapped only in prepareSpawn", async () => {
    const ver = stripComments(await read("packages/gateway/src/extensions/verified-extension.ts"));
    const forSpawn = ver.slice(
      ver.indexOf("export async function readVerifiedExtensionForSpawn("),
      ver.indexOf("export interface VerifiedExtensionForEval"),
    );
    // The one manifest the verifier parsed and checked carries the declaration out; no new read.
    expect(forSpawn.match(/readManifestTyped\(/g)).toHaveLength(1);
    expect(forSpawn).toMatch(/contractVersions: manifest\.contractVersions/);

    const rt = stripComments(await read("packages/gateway/src/extensions/extension-runtime.ts"));
    // One wrap, reached from prepareSpawn, keyed on the VERIFIED (staged) declaration.
    expect(rt.match(/wrapHandshakeSpec\(/g)).toHaveLength(1);
    expect(rt).toMatch(/staged\.contractVersions/);
    for (const banned of ["readVerifiedManifest", "readFileSync", "parseExtensionManifest"]) {
      expect(rt).not.toContain(banned);
    }

    // Production's reason dir is the gateway's data dir, a sibling of the observation dir and
    // never under the sandbox dir.
    const mesh = stripComments(
      await read("packages/gateway/src/platform/assemble/scheduler-mesh.ts"),
    );
    expect(mesh).toMatch(/handshakeReasonDir: join\(paths\.dataDir, "extension-handshake"\)/);
  });
});
