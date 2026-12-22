import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read } from "../../test/helpers/security-invariants.ts";
import { LocalIndex } from "../index/local-index.ts";
import { encodeBase64 } from "../util/base64.ts";
import { generateEd25519Keypair } from "../util/ed25519.ts";
import { setupI44 } from "./testing/i44-registry-verified-chain.test-helpers.ts";

describe("I44 — registry-sourced extension code arrives only through the verified chain, from its source registry", () => {
  // Real local-folder registries built by the shared fixture, a real migrated database, the real
  // installer and the real update runtime. A local registry makes no network request, so nothing
  // here needs a fetcher; the remote transport is covered by registry-fetch's own tests.
  const ID = "com.example.i44";
  const NO_NETWORK = {
    fetchFn: () => Promise.reject(new Error("no network in the I44 tests")),
    enforceAirGap: () => false,
    now: () => Date.now(),
    production: false,
    builtin: null,
  };

  const { roots, dbs } = setupI44();

  async function setup(registries: Record<string, string[]>) {
    const { buildTestRegistry } = await import(
      "../extensions/registry/__fixtures__/build-test-registry.ts"
    );
    const { insertRegistry } = await import("../extensions/registry/registry-store.ts");
    const { publisherKeyFingerprint } = await import("@nimbus-dev/registry-format");
    const { MockVault } = await import("../vault/mock.ts");
    const root = mkdtempSync(join(tmpdir(), "nimbus-i44-"));
    roots.push(root);
    const db = new Database(":memory:");
    dbs.push(db);
    LocalIndex.ensureSchema(db);
    const dirs = new Map<string, string>();
    for (const [name, versions] of Object.entries(registries)) {
      const dir = join(root, `registry-${name}`);
      const built = await buildTestRegistry(dir, {
        id: ID,
        versions: versions.map((version) => ({ version })),
      });
      insertRegistry(db, {
        name,
        url: dir,
        rootKey: built.rootKey,
        rootFingerprint: publisherKeyFingerprint(built.rootKey),
        lastSequence: 0,
        lastGeneratedAt: "2026-10-01T00:00:00Z",
        addedAt: 1,
        lastIndexSha256: null,
      });
      dirs.set(name, dir);
    }
    const dirOf = (name: string): string => {
      const d = dirs.get(name);
      if (d === undefined) throw new Error(`no registry folder ${name}`);
      return d;
    };
    return { db, root, dirOf, vault: new MockVault(), extensionsDir: join(root, "extensions") };
  }

  type Setup = Awaited<ReturnType<typeof setup>>;

  async function install(s: Setup, req: { id: string; registry?: string; version?: string }) {
    const { installFromRegistry } = await import("../extensions/registry/install-from-registry.ts");
    let asked = 0;
    const result = installFromRegistry(
      {
        db: s.db,
        extensionsDir: s.extensionsDir,
        vault: s.vault,
        fetch: NO_NETWORK,
        approve: async () => {
          asked++;
          return true;
        },
      },
      req,
    );
    return { result, asked: () => asked };
  }

  async function refusalOf(p: Promise<unknown>): Promise<string> {
    const { RegistryError } = await import("@nimbus-dev/registry-format");
    const settled = await p.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(settled).toBeInstanceOf(RegistryError);
    const e = settled as InstanceType<typeof RegistryError>;
    // `<code> <message>`: a registry that fails verification surfaces its own verification code.
    return `${e.code} ${e.message}`;
  }

  function installedIds(db: Database): string[] {
    return (db.query("SELECT id FROM extension").all() as Array<{ id: string }>).map((r) => r.id);
  }

  function installedVersion(db: Database): string | undefined {
    return (
      db.query("SELECT version FROM extension WHERE id = ?").get(ID) as { version: string } | null
    )?.version;
  }

  async function runtimeFor(s: Setup) {
    const { createAutoUpdateRuntime } = await import("../extensions/auto-update-init.ts");
    return createAutoUpdateRuntime({
      db: s.db,
      vault: s.vault,
      extensionsDir: s.extensionsDir,
      dataDir: join(s.root, "data"),
      fetch: NO_NETWORK,
      intervalHours: 24,
    });
  }

  test("behavioural: an index edited without the root key's signature refuses the install; nothing is asked or installed", async () => {
    const s = await setup({ main: ["1.0.0"] });
    const indexPath = join(s.dirOf("main"), "index.json");
    const index = JSON.parse(await readFile(indexPath, "utf8")) as {
      extensions: Record<string, { versions: Record<string, { packageSha256: string }> }>;
    };
    const v = index.extensions[ID]?.versions["1.0.0"];
    if (v === undefined) throw new Error("fixture lacks 1.0.0");
    v.packageSha256 = "0".repeat(64);
    writeFileSync(indexPath, JSON.stringify(index));
    const run = await install(s, { id: ID });
    expect(await refusalOf(run.result)).toMatch(
      /^ERR_REGISTRY_SIGNATURE_INVALID .*main: failed verification/,
    );
    expect(run.asked()).toBe(0);
    expect(installedIds(s.db)).toEqual([]);
  });

  test("behavioural: a package byte the signed index does not cover refuses the install before the owner is asked", async () => {
    const s = await setup({ main: ["1.0.0"] });
    const pkg = join(s.dirOf("main"), "extensions", ID, "1.0.0", "package.tgz");
    const bytes = new Uint8Array(await readFile(pkg));
    bytes[bytes.length - 1] = (bytes.at(-1) ?? 0) ^ 0xff;
    writeFileSync(pkg, bytes);
    const run = await install(s, { id: ID });
    expect(await refusalOf(run.result)).toMatch(/^ERR_REGISTRY_HASH_MISMATCH /);
    expect(run.asked()).toBe(0);
    expect(installedIds(s.db)).toEqual([]);
  });

  test("behavioural: a manifest byte the signed index does not cover refuses the install before the owner is asked", async () => {
    const s = await setup({ main: ["1.0.0"] });
    const manifest = join(s.dirOf("main"), "extensions", ID, "1.0.0", "manifest.json");
    const bytes = new Uint8Array(await readFile(manifest));
    // A byte inside the JSON (not the last, which could be a newline the parser ignores).
    const at = Math.floor(bytes.length / 2);
    bytes[at] = (bytes[at] ?? 0) ^ 0x01;
    writeFileSync(manifest, bytes);
    const run = await install(s, { id: ID });
    expect(await refusalOf(run.result)).toMatch(/^ERR_REGISTRY_HASH_MISMATCH .*manifest/);
    expect(run.asked()).toBe(0);
    expect(installedIds(s.db)).toEqual([]);
  });

  test("behavioural: an index signed by a key other than the pinned root, or with a lower sequence, refuses", async () => {
    const { getRegistry } = await import("../extensions/registry/registry-store.ts");
    const { resignIndex } = await import(
      "../extensions/registry/__fixtures__/build-test-registry.ts"
    );
    const s = await setup({ main: ["1.0.0"] });
    // Pin a different root key than the one the folder is signed with: the pin is never replaced.
    const other = encodeBase64(generateEd25519Keypair().pubkey);
    s.db.run("UPDATE extension_registry SET root_key = ? WHERE name = 'main'", [other]);
    expect(await refusalOf((await install(s, { id: ID })).result)).toMatch(
      /^ERR_REGISTRY_ROOT_KEY_CHANGED .*main: failed verification/,
    );
    expect(getRegistry(s.db, "main")?.rootKey).toBe(other);
    expect(installedIds(s.db)).toEqual([]);
    // Anti-rollback: a sequence older than the last one seen refuses.
    const s2 = await setup({ main: ["1.0.0"] });
    s2.db.run("UPDATE extension_registry SET last_sequence = 5 WHERE name = 'main'");
    const indexPath = join(s2.dirOf("main"), "index.json");
    resignIndex(indexPath, {
      ...(JSON.parse(await readFile(indexPath, "utf8")) as Record<string, unknown>),
      sequence: 4,
    });
    expect(await refusalOf((await install(s2, { id: ID })).result)).toMatch(
      /^ERR_REGISTRY_ROLLBACK .*main: failed verification/,
    );
    expect(installedIds(s2.db)).toEqual([]);
  });

  test("behavioural: an index re-served at an accepted sequence with different content refuses the install; nothing is asked or installed", async () => {
    const { getRegistry } = await import("../extensions/registry/registry-store.ts");
    const { fetchVerifiedIndex } = await import("../extensions/registry/registry-fetch.ts");
    const { resignIndex } = await import(
      "../extensions/registry/__fixtures__/build-test-registry.ts"
    );
    const s = await setup({ main: ["1.0.0"] });
    const row = getRegistry(s.db, "main");
    if (row === undefined) throw new Error("registry row missing");
    // The gateway accepts the index once: its sequence AND the document at it are now the floor.
    const accepted = await fetchVerifiedIndex({ ...NO_NETWORK, db: s.db }, row);
    expect(getRegistry(s.db, "main")?.lastIndexSha256).toMatch(/^[0-9a-f]{64}$/);
    // A force-pushed gh-pages: a validly signed, DIFFERENT index at that same sequence.
    const indexPath = join(s.dirOf("main"), "index.json");
    resignIndex(indexPath, {
      ...(JSON.parse(await readFile(indexPath, "utf8")) as Record<string, unknown>),
      sequence: accepted.sequence,
      generatedAt: "2026-10-30T00:00:00Z",
    });
    const run = await install(s, { id: ID });
    expect(await refusalOf(run.result)).toMatch(
      /^ERR_REGISTRY_EQUIVOCATION .*main: failed verification/,
    );
    expect(run.asked()).toBe(0);
    expect(installedIds(s.db)).toEqual([]);
  });

  test("behavioural: a bare id carried by two registries is refused, never prioritised", async () => {
    const { getExtensionSource } = await import("../extensions/registry/registry-store.ts");
    const s = await setup({ alpha: ["1.0.0"], beta: ["1.0.0"] });
    const run = await install(s, { id: ID });
    expect(await refusalOf(run.result)).toMatch(/^ERR_REGISTRY_AMBIGUOUS .*alpha, beta/);
    expect(run.asked()).toBe(0);
    expect(installedIds(s.db)).toEqual([]);
    // Naming the registry resolves it, and the install records THAT registry as the source.
    await (await install(s, { id: ID, registry: "beta" })).result;
    expect(getExtensionSource(s.db, ID)?.registry).toBe("beta");
  });

  test("behavioural: a bare id is refused while another registry cannot be read — never prioritised by reachability", async () => {
    const { getExtensionSource } = await import("../extensions/registry/registry-store.ts");
    const s = await setup({ alpha: ["1.0.0"], beta: ["1.0.0"] });
    // beta carries the same id but cannot be reached this call; alpha alone would resolve it.
    rmSync(s.dirOf("beta"), { recursive: true, force: true });
    const run = await install(s, { id: ID });
    expect(await refusalOf(run.result)).toMatch(
      /^ERR_REGISTRY_AMBIGUOUS .*beta: unreachable.*--registry <name>/,
    );
    expect(run.asked()).toBe(0);
    expect(installedIds(s.db)).toEqual([]);
    // Naming the reachable registry is unaffected.
    await (await install(s, { id: ID, registry: "alpha" })).result;
    expect(getExtensionSource(s.db, ID)?.registry).toBe("alpha");
  });

  test("behavioural: a newer version in a registry that is not the source is never offered", async () => {
    // Installed from `main` (1.0.0 only); `other` carries 9.0.0 of the same id under the same root key.
    const { buildTestRegistry } = await import(
      "../extensions/registry/__fixtures__/build-test-registry.ts"
    );
    const s = await setup({ main: ["1.0.0"], other: ["1.0.0", "9.0.0"] });
    await (await install(s, { id: ID, registry: "main" })).result;
    const runtime = await runtimeFor(s);
    await runtime.deps.forcePoll();
    expect(runtime.deps.cache.list()).toEqual([]);
    // Positive control: the same runtime DOES offer a newer version the source itself publishes.
    await buildTestRegistry(s.dirOf("main"), {
      id: ID,
      versions: [{ version: "1.0.0" }, { version: "2.0.0" }],
    });
    await runtime.deps.forcePoll();
    expect(runtime.deps.cache.list().map((u) => [u.toVersion, u.sourceRegistry])).toEqual([
      ["2.0.0", "main"],
    ]);
  });

  test("behavioural: a source registry re-pinned after detection — apply refuses and the update is no longer offered", async () => {
    const s = await setup({ main: ["1.0.0", "2.0.0"] });
    await (await install(s, { id: ID, version: "1.0.0" })).result;
    const runtime = await runtimeFor(s);
    await runtime.deps.forcePoll();
    const cached = runtime.deps.cache.get(ID);
    if (cached === undefined) throw new Error("no update detected");
    // The same name now holds a different root fingerprint than the one the extension came from.
    s.db.run("UPDATE extension_registry SET root_fingerprint = ? WHERE name = 'main'", [
      "f".repeat(32),
    ]);
    const settled = await runtime.deps.performUpgrade(cached).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(settled).toBeInstanceOf(Error);
    expect((settled as Error).message).toMatch(/^source_registry_changed: /);
    expect(installedVersion(s.db)).toBe("1.0.0");
    await runtime.deps.forcePoll();
    expect(runtime.deps.cache.list()).toEqual([]);
  });

  // ---- an author's clone (`registry.cloneSource`) --------------------------------------------

  test("behavioural: a clone of an unknown-key package writes no extension row", async () => {
    const { cloneRegistrySource } = await import("../extensions/registry/clone-source.ts");
    const s = await setup({ main: ["1.0.0"] });
    const out = await cloneRegistrySource(
      { db: s.db, fetch: NO_NETWORK },
      { id: ID },
      join(s.root, "data", "registry-clone-staging"),
    );
    expect(out.version).toBe("1.0.0");
    expect(readFileSync(out.archivePath).byteLength).toBeGreaterThan(0);
    expect(installedIds(s.db)).toEqual([]);
    // No Vault write is structural, not observed: `CloneSourceDeps` carries no Vault at all, and the
    // source pin below forbids `vault` and `publisherKeyDecision` in the clone path.
  });

  test("behavioural: a clone of a blocked version is refused, and nothing is staged", async () => {
    const { cloneRegistrySource } = await import("../extensions/registry/clone-source.ts");
    const { signTrustStatement } = await import("@nimbus-dev/registry-format");
    const { recordTrustStatements } = await import("../extensions/trust/trust-store.ts");
    const { TrustBlockError } = await import("../extensions/trust/trust-blocks.ts");
    const { encodeBase64 } = await import("../util/base64.ts");
    const nacl = (await import("tweetnacl")).default;
    const s = await setup({ main: ["1.0.0"] });
    const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 70);
    const nimbusKey = encodeBase64(nacl.sign.keyPair.fromSeed(seed).publicKey);
    const statement = await signTrustStatement(
      {
        kind: "extension.takedown",
        issuedAt: "2026-10-26T12:00:00Z",
        signerKey: nimbusKey,
        extensionId: ID,
        publisherId: "acme",
        versions: "*",
        reason: "malware",
      },
      seed,
    );
    recordTrustStatements(s.db, [statement], { kind: "feed", nimbusRootKey: nimbusKey }, 1);
    const staging = join(s.root, "data", "registry-clone-staging");
    const settled = await cloneRegistrySource({ db: s.db, fetch: NO_NETWORK }, { id: ID }, staging)
      .then(() => undefined)
      .catch((e: unknown) => e);
    expect(settled).toBeInstanceOf(TrustBlockError);
    expect(readdirSync(staging)).toEqual([]);
  });

  test("source pin: a clone goes through install's shared verified chain and makes no key decision", async () => {
    const forbidden =
      /publisherKeyDecision|extractVerifiedPackage|installExtensionFromLocalDirectory|writePublisherKey|fetchRegistryBytes|fetchHashedPackage|resolveRegistryEntry|vault/i;
    const file = stripComments(
      await read("packages/gateway/src/extensions/registry/clone-source.ts"),
    );
    // The clone function's own body, bounded at the next top-level declaration.
    const fnAt = file.indexOf("export async function cloneRegistrySource(");
    expect(fnAt).toBeGreaterThan(-1);
    const fnEnd = file.indexOf("\n}\n", fnAt);
    const fn = file.slice(fnAt, fnEnd === -1 ? undefined : fnEnd);
    expect(fn).toMatch(/await fetchVerifiedPackageBytes\(fetchDeps, deps\.db, \{/);
    // The archive is written only after the chain returned.
    expect(fn.indexOf("writeFileSync(")).toBeGreaterThan(
      fn.indexOf("await fetchVerifiedPackageBytes("),
    );
    // Nothing installed, extracted, approved or trusted, and no second way to the registry bytes —
    // in the function, and anywhere in its module (so its deps type carries no Vault either).
    expect(fn).not.toMatch(forbidden);
    expect(file).not.toMatch(forbidden);
    // The RPC door refreshes the trust feed (I48) BEFORE the clone, and hands it no Vault or gate.
    const rpc = stripComments(await read("packages/gateway/src/ipc/registry-rpc/clone-source.ts"));
    const doorAt = rpc.indexOf("async function handleCloneSource(");
    expect(doorAt).toBeGreaterThan(-1);
    const door = rpc.slice(doorAt, rpc.indexOf("\n}\n", doorAt));
    const freshAt = door.indexOf("await freshenTrustFeed(o.trustFeed, o.db, Date.now());");
    const cloneAt = door.indexOf("await cloneRegistrySource(");
    expect(freshAt).toBeGreaterThan(-1);
    expect(cloneAt).toBeGreaterThan(freshAt);
    expect(door).not.toMatch(/vault|ownerGate|publisherKeyDecision/i);
  });
});
