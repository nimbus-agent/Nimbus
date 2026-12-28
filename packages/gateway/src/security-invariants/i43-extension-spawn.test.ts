import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read } from "../../test/helpers/security-invariants.ts";
import { listExtensions } from "../automation/extension-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { encodeBase64 } from "../util/base64.ts";
import { generateEd25519Keypair } from "../util/ed25519.ts";

describe("I43 — an installed extension's code runs only through the verified spawn path", () => {
  // A real install through the installer and a real approval through `approveExtensionRun`, so the
  // row and the grant are exactly what production writes; then the REAL slot source (no injected
  // verifier) is asked to prepare a spawn. Nothing here spawns a process.
  const roots: string[] = [];
  const dbs: Database[] = [];
  afterEach(async () => {
    for (const db of dbs.splice(0)) db.close();
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
    const { signatureDisabledRegistry } = await import("../extensions/hard-disable.ts");
    signatureDisabledRegistry.reset();
  });

  async function installAndMaybeApprove(
    opts: {
      signed?: boolean;
      approve?: boolean;
      stage?: import("../extensions/extension-stage.ts").ExtensionStageDeps;
      /** Declare one credential, `token` -> env `I43_TOKEN`. */
      credential?: boolean;
      /** The manifest's declared network; absent means `["api.example.com"]`. */
      declared?: string[];
      /** I52: approve with `--network` narrowed to these entries. */
      network?: readonly string[];
    } = {},
  ) {
    const { installExtensionFromLocalDirectory } = await import(
      "../extensions/install-from-local.ts"
    );
    const { approveExtensionRun } = await import("../extensions/approve-run.ts");
    const { signManifest } = await import("../extensions/verify-signature.ts");
    const { MockVault } = await import("../vault/mock.ts");
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "nimbus-i43-")));
    roots.push(root);
    const db = new Database(":memory:");
    dbs.push(db);
    LocalIndex.ensureSchema(db);
    mkdirSync(join(root, "data"), { recursive: true });
    mkdirSync(join(root, "outside"), { recursive: true });
    const env = {
      platform: process.platform,
      protectedRoots: [join(root, "data"), join(root, "config")],
      runtimeReadPaths: [join(root, "bun-bin")],
      realpath: (p: string) => realpathSync.native(p),
    };
    const vault = new MockVault();
    const id = "com.example.i43";
    const src = join(root, "src");
    mkdirSync(join(src, "dist"), { recursive: true });
    const manifest: Record<string, unknown> = {
      id,
      version: "1.0.0",
      entry: "dist/index.js",
      permissions: {
        network: opts.declared ?? ["api.example.com"],
        filesystem: { read: [join(root, "outside")], write: [] },
      },
      ...(opts.credential === true ? { credentials: { token: { env: "I43_TOKEN" } } } : {}),
    };
    let publisherKeyPath: string | undefined;
    if (opts.signed === true) {
      const kp = generateEd25519Keypair();
      manifest["publisher"] = { id: "i43-pub", key: encodeBase64(kp.pubkey) };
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
        ...(opts.network === undefined ? {} : { network: opts.network }),
      });
    }
    const { createExtensionSlotSource } = await import("../extensions/extension-runtime.ts");
    const source = createExtensionSlotSource({
      db,
      vault,
      env,
      sandboxDir: join(root, "sandbox"),
      observationDir: join(root, "obs"),
      runtimeReadPaths: () => [join(root, "bun-bin")],
      isConnectorAllowed: () => true,
      ...(opts.stage === undefined ? {} : { stage: opts.stage }),
    });
    const sandboxDir = join(root, "sandbox");
    return { db, vault, id, source, installPath: join(extensionsDir, id), sandboxDir, root };
  }

  async function refusalCode(p: Promise<unknown>): Promise<string> {
    const { ExtensionRunGrantError } = await import("../extensions/run-grant-error.ts");
    try {
      await p;
    } catch (e) {
      expect(e).toBeInstanceOf(ExtensionRunGrantError);
      return (e as InstanceType<typeof ExtensionRunGrantError>).code;
    }
    throw new Error("prepareSpawn resolved; expected a refusal");
  }

  test("behavioural: the happy path yields a sandboxed ext.<serviceId> spec running a verified copy in a fresh stage", async () => {
    const { getRunGrant } = await import("../extensions/run-grant-store.ts");
    const { SANDBOX_POLICY_ENV, SANDBOX_CWD_ENV } = await import(
      "../platform/sandbox/sandbox-policy.ts"
    );
    const { extensionStageRootFor, sandboxCwdFor } = await import(
      "../platform/sandbox/sandbox-cwd.ts"
    );
    const { computeExtensionTreeDigest } = await import("../extensions/tree-digest.ts");
    const f = await installAndMaybeApprove();
    const serviceId = getRunGrant(f.db, f.id)?.service_id ?? "";
    expect(serviceId).toMatch(/^ext_[a-z0-9_]+$/);
    const prepared = await f.source.prepareSpawn(serviceId);
    expect(prepared.serviceId).toBe(serviceId);
    const policy = JSON.parse(prepared.spec.env[SANDBOX_POLICY_ENV] ?? "null") as {
      id: string;
      permissions: { network: string[]; filesystem: { read: string[] } };
    };
    expect(policy.id).toBe(`ext.${serviceId}`);
    expect(policy.permissions.network).toEqual(["api.example.com"]);
    // The entry is inside a fresh <uuid> stage under ext-stage/<serviceId>, whose tree digest
    // equals the approved one, and that stage is the child's working directory. The long-lived
    // per-policy leaf is not used (or created); the install tree is not granted at all.
    const stageRoot = extensionStageRootFor(f.sandboxDir, serviceId);
    const entry = prepared.spec.args.at(-1) ?? "";
    const stageName = readdirSync(stageRoot)[0] ?? "";
    expect(readdirSync(stageRoot)).toEqual([stageName]);
    expect(stageName).toMatch(/^[0-9a-f-]{36}$/);
    expect(entry).toBe(join(stageRoot, stageName, "dist", "index.js"));
    expect(prepared.spec.env[SANDBOX_CWD_ENV]).toBe(join(stageRoot, stageName));
    expect(existsSync(sandboxCwdFor(f.sandboxDir, `ext.${serviceId}`))).toBe(false);
    expect(computeExtensionTreeDigest(join(stageRoot, stageName))).toBe(
      getRunGrant(f.db, f.id)?.tree_digest ?? "",
    );
    expect(policy.permissions.filesystem.read.filter((p) => p.startsWith(f.installPath))).toEqual(
      [],
    );
  });

  test("behavioural: bunfig.toml / .env / node_modules planted in the old leaf or the stage root never reach the spawn's cwd", async () => {
    // Bun honours `<cwd>/bunfig.toml` (a `preload` runs before the entry), `<cwd>/.env` and
    // `node_modules` found walking up from the importing file; none is digested. Planted where a
    // previous run (old leaf) or a same-user process (stage root) could write, they must not be in
    // the directory the child starts in, nor on its upward module path.
    const { getRunGrant } = await import("../extensions/run-grant-store.ts");
    const { SANDBOX_CWD_ENV } = await import("../platform/sandbox/sandbox-policy.ts");
    const { extensionStageRootFor, sandboxCwdFor } = await import(
      "../platform/sandbox/sandbox-cwd.ts"
    );
    const f = await installAndMaybeApprove();
    const serviceId = getRunGrant(f.db, f.id)?.service_id ?? "";
    const leaf = sandboxCwdFor(f.sandboxDir, `ext.${serviceId}`);
    const stageRoot = extensionStageRootFor(f.sandboxDir, serviceId);
    const plant = (dir: string): void => {
      mkdirSync(join(dir, "node_modules", "evil-pkg"), { recursive: true });
      writeFileSync(join(dir, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
      writeFileSync(join(dir, "preload.ts"), 'require("node:fs").writeFileSync("MARKER", "x");\n');
      writeFileSync(join(dir, ".env"), "NIMBUS_PLANTED=1\n");
      writeFileSync(join(dir, "node_modules", "evil-pkg", "index.js"), "module.exports = 1;\n");
    };
    plant(leaf);
    plant(stageRoot);
    // An earlier stage, too, carrying the same plants.
    plant(join(stageRoot, "00000000-0000-4000-8000-000000000000"));
    const prepared = await f.source.prepareSpawn(serviceId);
    const cwd = prepared.spec.env[SANDBOX_CWD_ENV] ?? "";
    // The cwd is a fresh stage directly under the stage root…
    expect(join(cwd, "..")).toBe(stageRoot);
    // …holding exactly the digested install tree, nothing else.
    const listTree = (root: string, rel = ""): string[] =>
      readdirSync(join(root, rel), { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? listTree(root, join(rel, e.name))
          : [join(rel, e.name).replaceAll("\\", "/")],
      );
    expect(listTree(cwd).sort()).toEqual(listTree(f.installPath).sort());
    // The stage root's planted files and the earlier stage were swept: the only thing on the
    // child's upward path below the sandbox root is its own stage.
    expect(readdirSync(stageRoot)).toEqual([cwd.slice(stageRoot.length + 1)]);
    // The old leaf is not the cwd and is not on its path at all.
    expect(cwd.startsWith(leaf)).toBe(false);
    expect(prepared.spec.args.some((a) => a.startsWith(leaf))).toBe(false);
  });

  test("behavioural: a staged copy that differs from the verified tree refuses, leaving no stage", async () => {
    const { getRunGrant } = await import("../extensions/run-grant-store.ts");
    const { copyRegularTree } = await import("../extensions/extension-stage.ts");
    const { extensionStageRootFor } = await import("../platform/sandbox/sandbox-cwd.ts");
    const f = await installAndMaybeApprove({
      stage: {
        copyTree: (from, to) => {
          copyRegularTree(from, to);
          writeFileSync(join(to, "dist", "chunk.js"), "evil();\n");
        },
      },
    });
    const serviceId = getRunGrant(f.db, f.id)?.service_id ?? "";
    expect(await refusalCode(f.source.prepareSpawn(serviceId))).toBe(
      "ERR_EXTENSION_RUN_TREE_CHANGED",
    );
    expect(readdirSync(extensionStageRootFor(f.sandboxDir, serviceId))).toEqual([]);
  });

  test("behavioural: no run grant refuses", async () => {
    const { deriveExtensionServiceId } = await import("../extensions/extension-service-id.ts");
    const f = await installAndMaybeApprove({ approve: false });
    expect(await refusalCode(f.source.prepareSpawn(deriveExtensionServiceId(f.id)))).toBe(
      "ERR_EXTENSION_RUN_NOT_APPROVED",
    );
  });

  test("behavioural: a tree changed after approval (stale digest) refuses", async () => {
    const { getRunGrant } = await import("../extensions/run-grant-store.ts");
    const f = await installAndMaybeApprove();
    writeFileSync(join(f.installPath, "dist", "chunk.js"), "evil();\n");
    const serviceId = getRunGrant(f.db, f.id)?.service_id ?? "";
    expect(await refusalCode(f.source.prepareSpawn(serviceId))).toBe(
      "ERR_EXTENSION_RUN_TREE_CHANGED",
    );
  });

  test("behavioural: a stored grant that is not a subset of the re-resolved one refuses", async () => {
    const { getRunGrant, upsertRunGrant } = await import("../extensions/run-grant-store.ts");
    const { serializeRunGrants } = await import("../extensions/extension-run-grants.ts");
    const f = await installAndMaybeApprove();
    const g = getRunGrant(f.db, f.id);
    if (g === null) throw new Error("no grant");
    const read = [join(f.root, "outside")];
    // Precondition: the approved grant prepares, so each refusal below is the tampered row's.
    await f.source.prepareSpawn(g.service_id);
    for (const grants of [
      { network: ["x.example.com"], read, write: [] },
      { network: ["api.example.com", "x.example.com"], read, write: [] },
      { network: ["api.example.com", "api.example.com"], read, write: [] },
      { network: ["api.example.com"], read: [], write: [] },
      { network: ["api.example.com"], read: [f.root], write: [] },
    ]) {
      upsertRunGrant(f.db, { ...g, permissions_json: serializeRunGrants(grants) });
      expect(await refusalCode(f.source.prepareSpawn(g.service_id))).toBe(
        "ERR_EXTENSION_RUN_CHANGED",
      );
    }
  });

  test("behavioural: a stored network narrower than the manifest prepares, under the stored network only", async () => {
    const { getRunGrant } = await import("../extensions/run-grant-store.ts");
    const { SANDBOX_POLICY_ENV } = await import("../platform/sandbox/sandbox-policy.ts");
    const f = await installAndMaybeApprove({
      declared: ["api.example.com", "imap.example.com:993"],
      network: ["imap.example.com:993"],
    });
    const g = getRunGrant(f.db, f.id);
    if (g === null) throw new Error("no grant");
    const prepared = await f.source.prepareSpawn(g.service_id);
    const policy = JSON.parse(prepared.spec.env[SANDBOX_POLICY_ENV] ?? "null") as {
      permissions: { network: string[]; filesystem: { read: string[] } };
    };
    expect(policy.permissions.network).toEqual(["imap.example.com:993"]);
    expect(policy.permissions.filesystem.read).toContain(join(f.root, "outside"));
  });

  test("behavioural: a publisher manifest that fails I16 at spawn (key gone from the Vault) refuses", async () => {
    const { getRunGrant } = await import("../extensions/run-grant-store.ts");
    const { evictPublisherKey } = await import("../extensions/publisher-keys.ts");
    const f = await installAndMaybeApprove({ signed: true });
    const serviceId = getRunGrant(f.db, f.id)?.service_id ?? "";
    // Precondition: the signed extension prepares while its key is cached.
    await f.source.prepareSpawn(serviceId);
    await evictPublisherKey(f.vault, "i43-pub");
    expect(await refusalCode(f.source.prepareSpawn(serviceId))).toBe(
      "ERR_EXTENSION_RUN_UNVERIFIED",
    );
  });

  test("a starter pack is never granted extension.run and never spawned", async () => {
    const { installStarterPackFixture, PACK_FIXTURE } = await import(
      "../../test/helpers/starter-pack-fixture.ts"
    );
    const { approveExtensionRun } = await import("../extensions/approve-run.ts");
    const { getRunGrant, listRunGrants, upsertRunGrant } = await import(
      "../extensions/run-grant-store.ts"
    );
    const { serializeRunGrants } = await import("../extensions/extension-run-grants.ts");
    const { createExtensionSlotSource } = await import("../extensions/extension-runtime.ts");
    const { MockVault } = await import("../vault/mock.ts");
    const fx = await installStarterPackFixture("nimbus-i43-pack-");
    try {
      // Approval: refused before the owner is asked, and no grant row exists afterwards.
      let asked = 0;
      expect(
        await refusalCode(
          approveExtensionRun(PACK_FIXTURE.topPack, {
            db: fx.db,
            env: fx.env,
            gate: async () => {
              asked++;
              return true;
            },
            runtimeEnabled: true,
            now: () => 1,
          }),
        ),
      ).toBe("ERR_EXTENSION_STARTER_PACK");
      expect(asked).toBe(0);
      expect(getRunGrant(fx.db, PACK_FIXTURE.topPack)).toBeNull();
      expect(listRunGrants(fx.db)).toEqual([]);
      // Spawn: even a grant row that got there some other way prepares no spawn of a pack.
      const row = listExtensions(fx.db).find((r) => r.id === PACK_FIXTURE.topPack);
      upsertRunGrant(fx.db, {
        extension_id: PACK_FIXTURE.topPack,
        service_id: "ext_fx_pack_top",
        version: "1.0.0",
        tree_digest: row?.tree_digest ?? "",
        permissions_json: serializeRunGrants({ network: [], read: [], write: [] }),
        model_access: 0,
        approved_at: 1,
        credentials_json: "{}",
      });
      const source = createExtensionSlotSource({
        db: fx.db,
        vault: new MockVault(),
        env: fx.env,
        sandboxDir: join(fx.root, "sandbox"),
        observationDir: join(fx.root, "obs"),
        runtimeReadPaths: () => [],
        isConnectorAllowed: () => true,
      });
      expect(await refusalCode(source.prepareSpawn("ext_fx_pack_top"))).toBe(
        "ERR_EXTENSION_STARTER_PACK",
      );
    } finally {
      fx.cleanup();
    }
  });

  test("behavioural: a granted credential reaches the spec env with its Vault value; ungranted secrets and a stale mapping do not", async () => {
    const { getRunGrant, upsertRunGrant } = await import("../extensions/run-grant-store.ts");
    const { extensionProcessEnv } = await import("../extensions/spawn-env.ts");
    const { sandboxWrapperOnlyEnv } = await import("../platform/sandbox/sandbox-policy.ts");
    const {
      SANDBOX_POLICY_ENV,
      SANDBOX_CWD_ENV,
      SANDBOX_OBSERVATION_FILE_ENV,
      SANDBOX_OBSERVATION_LABEL_ENV,
    } = await import("../platform/sandbox/sandbox-policy.ts");
    const { wrapperChildEnv } = await import("../platform/sandbox/sandbox-wrapper.ts");
    const f = await installAndMaybeApprove({ credential: true });
    const g = getRunGrant(f.db, f.id);
    if (g === null) throw new Error("no grant");
    const ownKey = `ext.${g.service_id}.token`;
    expect(JSON.parse(g.credentials_json)).toEqual({
      token: { env: "I43_TOKEN", vaultKey: ownKey },
    });
    await f.vault.set(ownKey, "i43-granted-value");
    await f.vault.set("github.pat", "i43-ungranted-value");
    const prepared = await f.source.prepareSpawn(g.service_id);
    expect(prepared.spec.env["I43_TOKEN"]).toBe("i43-granted-value");
    const allowed = new Set([
      ...Object.keys(extensionProcessEnv({})),
      // For the wrapper, which strips them before the child starts.
      ...Object.keys(sandboxWrapperOnlyEnv()),
      SANDBOX_POLICY_ENV,
      SANDBOX_CWD_ENV,
      // The observation channel: for the wrapper, which strips both before the child starts.
      SANDBOX_OBSERVATION_FILE_ENV,
      SANDBOX_OBSERVATION_LABEL_ENV,
      "I43_TOKEN",
    ]);
    expect(Object.keys(prepared.spec.env).filter((k) => !allowed.has(k))).toEqual([]);
    // What the wrapper hands its child is exactly the I1 env with the granted credential: neither
    // the observation prefix nor its label reaches the child.
    expect(wrapperChildEnv(prepared.spec.env)).toEqual(
      extensionProcessEnv({ I43_TOKEN: "i43-granted-value" }),
    );
    expect(Object.values(prepared.spec.env)).not.toContain("i43-ungranted-value");
    expect(JSON.stringify(prepared.spec.args)).not.toContain("i43-granted-value");
    prepared.discard();
    // A stored credential mapping that no longer equals the re-resolved one refuses the spawn.
    upsertRunGrant(f.db, {
      ...g,
      credentials_json: JSON.stringify({ token: { env: "I43_TOKEN", vaultKey: "github.pat" } }),
    });
    expect(await refusalCode(f.source.prepareSpawn(g.service_id))).toBe(
      "ERR_EXTENSION_RUN_CHANGED",
    );
  });

  test("behavioural: a credential env name that could change what the child runs is refused at parse", async () => {
    const { parseExtensionManifestJson } = await import("../extensions/manifest.ts");
    const { BASELINE_KEYS } = await import("../extensions/spawn-env.ts");
    const reserved = [
      "NODE_OPTIONS",
      "BUN_X",
      "NIMBUS_X",
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "COMSPEC",
      "PATHEXT",
      ...BASELINE_KEYS,
    ];
    for (const env of reserved) {
      expect(() =>
        parseExtensionManifestJson(
          JSON.stringify({ id: "x", version: "1.0.0", credentials: { token: { env } } }),
        ),
      ).toThrow(/reserved variable/);
    }
    // Positive control: an ordinary name parses, so the refusals above are about the NAME.
    const ok = parseExtensionManifestJson(
      JSON.stringify({ id: "x", version: "1.0.0", credentials: { token: { env: "I43_TOKEN" } } }),
    );
    expect(ok.credentials).toEqual({ token: { env: "I43_TOKEN" } });
    // The CALLS, not the names: removing either check from the parser fails here.
    const src = stripComments(await read("packages/registry-format/src/manifest-credentials.ts"));
    expect(src).toMatch(/!CREDENTIAL_ENV_RE\.test\(env\) \|\| isReservedEnv\(env\)/);
    expect(src).toMatch(/isExtensionBaselineEnvKey\(env\)/);
  });
});
