import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { insertExtensionRow } from "../automation/extension-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import {
  SANDBOX_CWD_ENV,
  SANDBOX_OBSERVATION_FILE_ENV,
  SANDBOX_OBSERVATION_LABEL_ENV,
  SANDBOX_POLICY_ENV,
} from "../platform/sandbox/sandbox-policy.ts";
import { MockVault } from "../vault/mock.ts";
import { approveExtensionRun } from "./approve-run.ts";
import type { ContinuityEntry } from "./continuity/continuity-table.ts";
import type { ExtensionRunGrantEnv } from "./extension-run-grants.ts";
import { createExtensionSlotSource } from "./extension-runtime.ts";
import { installExtensionFromLocalDirectory } from "./install-from-local.ts";
import { ExtensionRunGrantError } from "./run-grant-error.ts";
import { getRunGrant, upsertRunGrant } from "./run-grant-store.ts";
import { extensionProcessEnv } from "./spawn-env.ts";
import {
  OBS_DIR,
  setupExtensionRuntimeTests,
  stages,
} from "./testing/extension-runtime.test-helpers.ts";
import { encodeBase64, generateEd25519Keypair, signManifest } from "./verify-signature.ts";

const { cleanups, realInstall } = setupExtensionRuntimeTests();

function seed(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  for (const [id, enabled] of [
    ["a.on", true],
    ["b.off", false],
  ] as const) {
    insertExtensionRow(db, {
      id,
      version: "1.0.0",
      install_path: join(process.cwd(), id),
      manifest_hash: "h",
      entry_hash: "e",
      enabled: enabled ? 1 : 0,
      installed_at: 1,
      last_verified_at: 1,
    });
    upsertRunGrant(db, {
      extension_id: id,
      service_id: id === "a.on" ? "ext_a" : "ext_b",
      version: "1.0.0",
      tree_digest: "d",
      permissions_json: "{}",
      model_access: 0,
      approved_at: 1,
      credentials_json: "{}",
    });
  }
  return db;
}

describe("createExtensionSlotSource", () => {
  const env = {} as ExtensionRunGrantEnv;
  const mk = (db: Database, allowed: boolean, verify: never, sandboxDir = "x") =>
    createExtensionSlotSource({
      db,
      vault: new MockVault(),
      env,
      sandboxDir,
      runtimeReadPaths: () => [],
      isConnectorAllowed: () => allowed,
      verify,
      observationDir: OBS_DIR,
    });

  test("isAllowed reads the policy predicate; disabledExtensionIdFor names only an approved-but-disabled extension", () => {
    const db = seed();
    expect(mk(db, true, (async () => {}) as never).isAllowed("ext_a")).toBe(true);
    expect(mk(db, false, (async () => {}) as never).isAllowed("ext_a")).toBe(false);
    const src = mk(db, true, (async () => {}) as never);
    expect(src.disabledExtensionIdFor("ext_b")).toBe("b.off");
    expect(src.disabledExtensionIdFor("ext_a")).toBeUndefined();
    expect(src.disabledExtensionIdFor("ext_zzz")).toBeUndefined();
  });

  test("listServiceIds excludes disabled rows", () => {
    const calls: unknown[] = [];
    const src = mk(seed(), true, (async () => {
      calls.push(1);
    }) as never);
    expect(src.listServiceIds()).toEqual(["ext_a"]);
    expect(calls).toHaveLength(0);
  });

  test("policy refusal happens before the verifier", async () => {
    const calls: unknown[] = [];
    const src = mk(seed(), false, (async () => {
      calls.push(1);
    }) as never);
    await expect(src.prepareSpawn("ext_a")).rejects.toMatchObject({
      code: "ERR_EXTENSION_RUN_POLICY",
    });
    expect(calls).toHaveLength(0);
  });

  test("unknown service id is not approved", async () => {
    const src = mk(seed(), true, (async () => {}) as never);
    const err = await src.prepareSpawn("ext_zzz").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExtensionRunGrantError);
    expect((err as ExtensionRunGrantError).code).toBe("ERR_EXTENSION_RUN_NOT_APPROVED");
  });

  test("a verified service id that differs from the requested one is RUN_CHANGED", async () => {
    const { v } = realInstall();
    const src = mk(seed(), true, (async () => ({ ...v, serviceId: "ext_other" })) as never);
    await expect(src.prepareSpawn("ext_a")).rejects.toMatchObject({
      code: "ERR_EXTENSION_RUN_CHANGED",
    });
  });

  test("happy path stages under ext-stage/<serviceId>, the spec runs the staged entry with the stage as cwd", async () => {
    const { v, sandboxDir, stageRoot, leaf } = realInstall("ext_a");
    const src = mk(seed(), true, (async () => v) as never, sandboxDir);
    const p = await src.prepareSpawn("ext_a");
    expect(p.extensionId).toBe("foo.bar");
    expect(p.serviceId).toBe("ext_a");
    expect(stages(stageRoot)).toHaveLength(1);
    const stagePath = join(stageRoot, stages(stageRoot)[0] ?? "");
    expect(p.spec.args.at(-1)).toBe(join(stagePath, "dist", "index.js"));
    expect(p.spec.env[SANDBOX_CWD_ENV]).toBe(stagePath);
    expect(existsSync(leaf)).toBe(false);
    const policy = JSON.parse(p.spec.env[SANDBOX_POLICY_ENV] ?? "null") as {
      permissions: { filesystem: { read: string[] } };
    };
    expect(policy.permissions.filesystem.read).not.toContain(v.installPath);
  });

  test("discard deletes the stage this preparation made, and only that one", async () => {
    const { v, sandboxDir, stageRoot } = realInstall("ext_a");
    const src = mk(seed(), true, (async () => v) as never, sandboxDir);
    const p = await src.prepareSpawn("ext_a");
    expect(stages(stageRoot)).toHaveLength(1);
    p.discard();
    expect(stages(stageRoot)).toEqual([]);
    expect(existsSync(stageRoot)).toBe(true);
  });
});

describe("prepareSpawn: credentials reach the child only through extensionProcessEnv (I1/I43)", () => {
  const ID = "com.example.readwise";
  const TOKEN = "rw-secret-token-value";
  const OTHER = "unrelated-secret-value";

  /**
   * A real signed install, bound through a fixture continuity entry to the legacy `readwise`
   * connector and approved through `approveExtensionRun`; the slot source uses the REAL verifier
   * with the same table. Nothing here spawns a process.
   */
  async function boundFixture(token: string) {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "nimbus-ext-cred-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const db = new Database(":memory:");
    cleanups.push(() => db.close());
    LocalIndex.ensureSchema(db);
    mkdirSync(join(root, "data"), { recursive: true });
    const env: ExtensionRunGrantEnv = {
      platform: process.platform,
      protectedRoots: [join(root, "data"), join(root, "config")],
      runtimeReadPaths: [join(root, "bun-bin")],
      realpath: (p) => realpathSync.native(p),
    };
    const vault = new MockVault();
    const src = join(root, "src");
    mkdirSync(join(src, "dist"), { recursive: true });
    const kp = generateEd25519Keypair();
    const manifest: Record<string, unknown> = {
      id: ID,
      version: "1.0.0",
      entry: "dist/index.js",
      credentials: { token: { env: "READWISE_TOKEN" } },
      publisher: { id: "rw-pub", key: encodeBase64(kp.pubkey) },
    };
    manifest["signature"] = await signManifest(manifest, kp.privkey);
    const publisherKeyPath = join(root, "pub.key");
    writeFileSync(publisherKeyPath, `${encodeBase64(kp.pubkey)}\n`);
    writeFileSync(join(src, "nimbus.extension.json"), JSON.stringify(manifest));
    writeFileSync(join(src, "dist", "index.js"), "export {};\n");
    await installExtensionFromLocalDirectory({
      db,
      extensionsDir: join(root, "data", "extensions"),
      sourcePath: src,
      approve: async () => true,
      vault,
      publisherKeyPath,
    });
    db.run("UPDATE extension SET source_root_fingerprint = 'root-fp' WHERE id = ?", [ID]);
    const table: ContinuityEntry[] = [
      {
        legacyServiceId: "readwise",
        extensionId: ID,
        publisherKey: encodeBase64(kp.pubkey),
        sourceRootFingerprint: "root-fp",
        credentials: { token: "readwise.token" },
        expectedPermissions: { network: [], read: [], write: [] },
        itemTypes: [],
      },
    ];
    await approveExtensionRun(ID, {
      db,
      env,
      gate: async () => true,
      runtimeEnabled: true,
      now: () => 1,
      continuityTable: table,
    });
    // The granted (legacy) key, plus secrets the extension was never granted: among them the key
    // its OWN keyspace would use had it not been bound.
    await vault.set("readwise.token", token);
    await vault.set("github.pat", OTHER);
    await vault.set("ext.ext_com_example_readwise.token", OTHER);
    const serviceId = getRunGrant(db, ID)?.service_id ?? "";
    const source = createExtensionSlotSource({
      db,
      vault,
      env,
      sandboxDir: join(root, "sandbox"),
      runtimeReadPaths: () => [join(root, "bun-bin")],
      isConnectorAllowed: () => true,
      continuityTable: table,
      observationDir: join(root, "obs"),
    });
    return { source, serviceId };
  }

  const allowedKeys = (extra: readonly string[]): Set<string> =>
    new Set([
      ...Object.keys(extensionProcessEnv({})),
      SANDBOX_POLICY_ENV,
      SANDBOX_CWD_ENV,
      SANDBOX_OBSERVATION_FILE_ENV,
      SANDBOX_OBSERVATION_LABEL_ENV,
      ...extra,
    ]);

  test("spawn env carries READWISE_TOKEN from the granted key only", async () => {
    const { source, serviceId } = await boundFixture(TOKEN);
    expect(serviceId).toBe("ext_com_example_readwise");
    const p = await source.prepareSpawn(serviceId);
    expect(p.spec.env["READWISE_TOKEN"]).toBe(TOKEN);
    // A fresh per-spawn prefix in the gateway's observation directory, named by the service id.
    const prefix = p.spec.env[SANDBOX_OBSERVATION_FILE_ENV] ?? "";
    expect(basename(dirname(prefix))).toBe("obs");
    expect(basename(prefix).startsWith(`${serviceId}.`)).toBe(true);
    expect(basename(prefix).slice(serviceId.length)).toMatch(/^\.\d+\.[0-9a-f]{8}$/);
    const allowed = allowedKeys(["READWISE_TOKEN"]);
    for (const k of Object.keys(p.spec.env)) expect(allowed.has(k)).toBe(true);
    // No ungranted secret reaches the child under any name, and no value travels in argv.
    expect(Object.values(p.spec.env)).not.toContain(OTHER);
    expect(JSON.stringify(p.spec.args)).not.toContain(TOKEN);
    expect(JSON.stringify(p.spec.args)).not.toContain(OTHER);
    p.discard();
  });

  test("blank vault value -> env var absent, not empty", async () => {
    const { source, serviceId } = await boundFixture("   ");
    const p = await source.prepareSpawn(serviceId);
    expect(Object.hasOwn(p.spec.env, "READWISE_TOKEN")).toBe(false);
    const allowed = allowedKeys([]);
    for (const k of Object.keys(p.spec.env)) expect(allowed.has(k)).toBe(true);
    p.discard();
  });

  test("a refused verification reads no credential from the Vault", async () => {
    const reads: string[] = [];
    const vault = new MockVault();
    const get = vault.get.bind(vault);
    vault.get = async (k: string) => {
      reads.push(k);
      return get(k);
    };
    const src = createExtensionSlotSource({
      db: seed(),
      vault,
      env: {} as ExtensionRunGrantEnv,
      sandboxDir: "x",
      observationDir: "x-obs",
      runtimeReadPaths: () => [],
      isConnectorAllowed: () => true,
      verify: (async () => {
        throw new ExtensionRunGrantError("ERR_EXTENSION_RUN_CHANGED", "changed");
      }) as never,
    });
    await expect(src.prepareSpawn("ext_a")).rejects.toMatchObject({
      code: "ERR_EXTENSION_RUN_CHANGED",
    });
    expect(reads).toEqual([]);
  });
});
