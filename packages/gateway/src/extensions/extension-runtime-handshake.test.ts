/**
 * `prepareSpawn` and the contract handshake: a verified extension that declares `contractVersions`
 * runs behind the `__nimbus-handshake` self-role, and one that does not runs exactly as before.
 *
 * A sibling of `extension-runtime.test.ts` (capped by the file-size ratchet). The verifier is
 * injected (it is driven for real in `i43-extension-handshake.test.ts`); the stage is the real copy.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { insertExtensionRow } from "../automation/extension-store.ts";
import type { ServerSpec } from "../connectors/lazy-mesh/slot.ts";
import { LocalIndex } from "../index/local-index.ts";
import { selfSpawn } from "../platform/runtime-layout.ts";
import { extensionStageRootFor } from "../platform/sandbox/sandbox-cwd.ts";
import {
  HANDSHAKE_DECLARED_ENV,
  HANDSHAKE_LABEL_ENV,
  HANDSHAKE_REASON_FILE_ENV,
  SANDBOX_OBSERVATION_FILE_ENV,
} from "../platform/sandbox/sandbox-policy.ts";
import { MockVault } from "../vault/mock.ts";
import type { ExtensionRunGrantEnv } from "./extension-run-grants.ts";
import {
  buildExtensionSpawnSpec,
  createExtensionSlotSource,
  type ExtensionSlotSourceDeps,
} from "./extension-runtime.ts";
import { upsertRunGrant } from "./run-grant-store.ts";
import { computeExtensionTreeDigest } from "./tree-digest.ts";
import type { VerifiedExtensionForSpawn } from "./verified-extension.ts";

const SERVICE_ID = "ext_foo";
const EXTENSION_ID = "foo.bar";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

/** A real install tree, a row and grant naming it, and a slot source whose verifier returns `v`. */
function fixture(opts: { contractVersions?: readonly string[]; reasonDir?: boolean } = {}): {
  deps: ExtensionSlotSourceDeps;
  v: VerifiedExtensionForSpawn;
  root: string;
  reasonDir: string;
} {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "nimbus-ext-hs-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const installPath = join(root, "install");
  mkdirSync(join(installPath, "dist"), { recursive: true });
  writeFileSync(join(installPath, "nimbus.extension.json"), "{}");
  writeFileSync(join(installPath, "dist", "index.js"), "export {};\n");
  const treeDigest = computeExtensionTreeDigest(installPath);
  const v: VerifiedExtensionForSpawn = {
    extensionId: EXTENSION_ID,
    serviceId: SERVICE_ID,
    version: "1.2.3",
    installPath,
    entryPath: join(installPath, "dist", "index.js"),
    grants: { network: [], read: [], write: [] },
    treeDigest,
    credentials: {},
    ...(opts.contractVersions === undefined ? {} : { contractVersions: opts.contractVersions }),
  };
  const db = new Database(":memory:");
  cleanups.push(() => db.close());
  LocalIndex.ensureSchema(db);
  insertExtensionRow(db, {
    id: EXTENSION_ID,
    version: "1.2.3",
    install_path: installPath,
    manifest_hash: "0".repeat(64),
    entry_hash: "0".repeat(64),
    installed_at: 1,
    last_verified_at: 1,
    tree_digest: treeDigest,
  });
  upsertRunGrant(db, {
    extension_id: EXTENSION_ID,
    service_id: SERVICE_ID,
    version: "1.2.3",
    tree_digest: treeDigest,
    permissions_json: '{"network":[],"read":[],"write":[]}',
    model_access: 0,
    approved_at: 1,
    credentials_json: "{}",
  });
  // Not created up front: prepareSpawn makes it.
  const reasonDir = join(root, "data", "extension-handshake");
  const deps: ExtensionSlotSourceDeps = {
    db,
    vault: new MockVault(),
    env: {} as ExtensionRunGrantEnv,
    sandboxDir: join(root, "sandbox"),
    observationDir: join(root, "data", "extension-observations"),
    runtimeReadPaths: () => [join(root, "bun-bin")],
    isConnectorAllowed: () => true,
    readManifest: () => undefined,
    verify: async () => v,
    ...(opts.reasonDir === false ? {} : { handshakeReasonDir: reasonDir }),
  };
  return { deps, v, root, reasonDir };
}

/** What `buildExtensionSpawnSpec` builds today for the one stage `prepareSpawn` just made. */
function todaysSpec(f: ReturnType<typeof fixture>, observationPrefix: string): ServerSpec {
  const stageRoot = extensionStageRootFor(f.deps.sandboxDir, SERVICE_ID);
  const [stage] = readdirSync(stageRoot);
  if (stage === undefined) throw new Error("no stage");
  const stagePath = join(stageRoot, stage);
  return buildExtensionSpawnSpec(
    { ...f.v, stagePath, entryPath: join(stagePath, "dist", "index.js") },
    { runtimeReadPaths: f.deps.runtimeReadPaths(), observationPrefix, credentialEnv: {} },
  );
}

const HANDSHAKE_KEYS = [HANDSHAKE_DECLARED_ENV, HANDSHAKE_LABEL_ENV, HANDSHAKE_REASON_FILE_ENV];

function withoutHandshakeKeys(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !HANDSHAKE_KEYS.includes(k)));
}

describe("prepareSpawn — the contract handshake is opt-in", () => {
  test("regression: a non-declaring extension's spec is today's, byte for byte, with no reader", async () => {
    const f = fixture();
    const prepared = await createExtensionSlotSource(f.deps).prepareSpawn(SERVICE_ID);
    const prefix = prepared.spec.env[SANDBOX_OBSERVATION_FILE_ENV] ?? "";
    expect(prepared.spec).toEqual(todaysSpec(f, prefix));
    expect(JSON.stringify(prepared.spec)).toBe(JSON.stringify(todaysSpec(f, prefix)));
    expect("readHandshakeRefusal" in prepared).toBe(false);
    for (const k of HANDSHAKE_KEYS) expect(prepared.spec.env[k]).toBeUndefined();
    // Nothing is made for a spawn that cannot be refused.
    expect(existsSync(f.reasonDir)).toBe(false);
  });

  test("a declaring extension runs behind the handshake role, its reason file under the reason dir", async () => {
    const f = fixture({ contractVersions: ["1"] });
    const prepared = await createExtensionSlotSource(f.deps).prepareSpawn(SERVICE_ID);
    const { spec } = prepared;
    const inner = todaysSpec(f, spec.env[SANDBOX_OBSERVATION_FILE_ENV] ?? "");
    const role = selfSpawn("handshake", [inner.command, ...inner.args]);
    expect(spec.command).toBe(role.command);
    expect(spec.args).toEqual(role.args);
    expect(spec.args.slice(-(inner.args.length + 1))).toEqual([inner.command, ...inner.args]);
    expect(spec.env[HANDSHAKE_DECLARED_ENV]).toBe('["1"]');
    expect(spec.env[HANDSHAKE_LABEL_ENV]).toBe(EXTENSION_ID);
    const reasonFile = spec.env[HANDSHAKE_REASON_FILE_ENV] ?? "";
    expect(dirname(reasonFile)).toBe(f.reasonDir);
    expect(basename(reasonFile)).toMatch(/^ext_foo\.\d+\.[0-9a-f]{8}$/);
    expect(statSync(f.reasonDir).isDirectory()).toBe(true);
    // Never under the sandbox dir: no spawn's grant reaches it.
    expect(reasonFile.startsWith(f.deps.sandboxDir)).toBe(false);
    // The inner (sandbox wrapper's) env is kept whole.
    expect(withoutHandshakeKeys(spec.env)).toEqual(inner.env);
    expect(typeof prepared.readHandshakeRefusal).toBe("function");
  });

  test("the reader reads, trims and deletes the token; no file reads undefined; it never throws", async () => {
    const f = fixture({ contractVersions: ["1", "2"] });
    const prepared = await createExtensionSlotSource(f.deps).prepareSpawn(SERVICE_ID);
    const read = prepared.readHandshakeRefusal;
    if (read === undefined) throw new Error("no reader");
    const reasonFile = prepared.spec.env[HANDSHAKE_REASON_FILE_ENV] ?? "";
    expect(read()).toBeUndefined();
    writeFileSync(reasonFile, "declaration-mismatch\n");
    expect(read()).toBe("declaration-mismatch");
    expect(existsSync(reasonFile)).toBe(false);
    expect(read()).toBeUndefined();
    // An empty file is no reason (and is still removed). `wx` refuses an existing file, so this
    // write also proves the read above deleted it.
    writeFileSync(reasonFile, "  \n", { flag: "wx" });
    expect(read()).toBeUndefined();
    expect(existsSync(reasonFile)).toBe(false);
    // Something the reader cannot read as a file: undefined, not a throw.
    mkdirSync(reasonFile);
    expect(read()).toBeUndefined();
  });

  test("discard() deletes the reason file along with the stage", async () => {
    const f = fixture({ contractVersions: ["1"] });
    const prepared = await createExtensionSlotSource(f.deps).prepareSpawn(SERVICE_ID);
    const reasonFile = prepared.spec.env[HANDSHAKE_REASON_FILE_ENV] ?? "";
    writeFileSync(reasonFile, "not-json\n");
    prepared.discard();
    expect(existsSync(reasonFile)).toBe(false);
    expect(readdirSync(extensionStageRootFor(f.deps.sandboxDir, SERVICE_ID))).toEqual([]);
  });

  test("with no handshakeReasonDir a declaring extension is still wrapped, with no reason key and no reader", async () => {
    const f = fixture({ contractVersions: ["1"], reasonDir: false });
    const prepared = await createExtensionSlotSource(f.deps).prepareSpawn(SERVICE_ID);
    const inner = todaysSpec(f, prepared.spec.env[SANDBOX_OBSERVATION_FILE_ENV] ?? "");
    expect(prepared.spec.args).toEqual(selfSpawn("handshake", [inner.command, ...inner.args]).args);
    expect(prepared.spec.env[HANDSHAKE_DECLARED_ENV]).toBe('["1"]');
    expect(prepared.spec.env[HANDSHAKE_LABEL_ENV]).toBe(EXTENSION_ID);
    expect(HANDSHAKE_REASON_FILE_ENV in prepared.spec.env).toBe(false);
    expect("readHandshakeRefusal" in prepared).toBe(false);
    expect(existsSync(f.reasonDir)).toBe(false);
  });
});

describe("prepareSpawn — a reason directory that cannot be made", () => {
  test("refuses the spawn and leaves no stage behind", async () => {
    const f = fixture({ contractVersions: ["1"] });
    // A regular file where the reason directory's parent should be: mkdir cannot succeed.
    writeFileSync(join(f.root, "data"), "not a directory");
    await expect(createExtensionSlotSource(f.deps).prepareSpawn(SERVICE_ID)).rejects.toThrow();
    expect(readdirSync(extensionStageRootFor(f.deps.sandboxDir, SERVICE_ID))).toEqual([]);
  });
});
