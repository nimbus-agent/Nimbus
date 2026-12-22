import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { LocalIndex } from "../index/local-index.ts";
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

  // ---- dependencies (extension dependencies, PR 2) -------------------------------------------

  const DEP = "com.example.i44.dep";
  const DEP2 = "com.example.i44.dep2";

  /** Remote registries (`https://<name>.test/`) served from folders; every requested URL is logged. */
  async function remoteSetup(
    registries: Record<
      string,
      Record<string, Array<{ version: string; dependsOn?: Record<string, unknown> }>>
    >,
  ) {
    const { buildMultiExtensionRegistry } = await import(
      "../extensions/registry/__fixtures__/build-test-registry.ts"
    );
    const { insertRegistry } = await import("../extensions/registry/registry-store.ts");
    const { MockVault } = await import("../vault/mock.ts");
    const root = mkdtempSync(join(tmpdir(), "nimbus-i44-deps-"));
    roots.push(root);
    const db = new Database(":memory:");
    dbs.push(db);
    LocalIndex.ensureSchema(db);
    const dirs = new Map<string, string>();
    for (const [name, exts] of Object.entries(registries)) {
      const dir = join(root, `registry-${name}`);
      const keys = await buildMultiExtensionRegistry(dir, exts as never);
      insertRegistry(db, {
        name,
        url: `https://${name}.test/`,
        rootKey: keys.rootKey,
        rootFingerprint: publisherKeyFingerprint(keys.rootKey),
        lastSequence: 0,
        lastGeneratedAt: "2026-10-01T00:00:00Z",
        addedAt: 1,
        lastIndexSha256: null,
      });
      dirs.set(name, dir);
    }
    const urls: string[] = [];
    const fetchBag = {
      ...NO_NETWORK,
      fetchFn: (url: string) => {
        urls.push(url);
        const u = new URL(url);
        const dir = dirs.get(u.hostname.replace(/\.test$/, ""));
        if (dir === undefined) return Promise.resolve(new Response("down", { status: 503 }));
        try {
          return Promise.resolve(
            new Response(readFileSync(join(dir, ...u.pathname.split("/").filter(Boolean)))),
          );
        } catch {
          return Promise.resolve(new Response("missing", { status: 404 }));
        }
      },
    };
    return { db, urls, fetchBag, vault: new MockVault(), extensionsDir: join(root, "extensions") };
  }

  type RemoteSetup = Awaited<ReturnType<typeof remoteSetup>>;

  /** `registry.install` exactly as the CLI reaches it, recording every type the owner gate is asked. */
  async function installViaRpc(s: RemoteSetup, id: string, registry: string) {
    const { dispatchRegistryRpc } = await import("../ipc/registry-rpc.ts");
    const asked: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const run = dispatchRegistryRpc({
      method: "registry.install",
      params: { id, registry },
      db: s.db,
      fetch: s.fetchBag,
      extensionsDir: s.extensionsDir,
      vault: s.vault,
      ownerGate: async (a) => {
        asked.push(a);
        return true;
      },
    });
    return { run, asked };
  }

  test("behavioural: a string dependency is never fetched from another registry", async () => {
    // Both registries carry the dependency; the root lives in `main` and names it by bare range.
    const s = await remoteSetup({
      main: {
        [ID]: [{ version: "1.0.0", dependsOn: { [DEP]: "^1.0.0" } }],
        [DEP]: [{ version: "1.0.0" }],
      },
      other: { [DEP]: [{ version: "1.0.0" }] },
    });
    const { run } = await installViaRpc(s, ID, "main");
    await run;
    expect(installedIds(s.db).sort()).toEqual([DEP, ID].sort());
    // The callee: the dependency's manifest and package were requested from `main` and from no other
    // registry (a positive control: the same URLs under `other` are what a wrong source would hit).
    const forDep = s.urls.filter((u) => u.includes(`/extensions/${DEP}/`));
    expect(forDep).toEqual([
      `https://main.test/extensions/${DEP}/1.0.0/manifest.json`,
      `https://main.test/extensions/${DEP}/1.0.0/package.tgz`,
    ]);
    expect(
      s.urls.filter((u) => u.includes("/extensions/") && u.startsWith("https://other.test/")),
    ).toEqual([]);
    // Ledger rows by registry: the dependency's one `registry.manifest` row names the root's registry.
    const rows = s.db
      .query(
        "SELECT payload_summary AS p FROM egress_ledger WHERE method = 'registry.manifest' AND payload_summary LIKE ?",
      )
      .all(`%${DEP}%`) as Array<{ p: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.p).toContain("main.test");
    expect(rows[0]?.p).not.toContain("other.test");

    // An installed copy satisfies the dependency only when it came from that registry: a copy the
    // owner installed from `other` is refused for a root that resolves its dependency to `main`,
    // before any prompt, and its recorded source is untouched.
    const t = await remoteSetup({
      main: {
        [ID]: [{ version: "1.0.0", dependsOn: { [DEP]: "^1.0.0" } }],
        [DEP]: [{ version: "1.0.0" }],
      },
      other: { [DEP]: [{ version: "1.0.0" }] },
    });
    const { installFromRegistry } = await import("../extensions/registry/install-from-registry.ts");
    const { getExtensionSource } = await import("../extensions/registry/registry-store.ts");
    let asked = 0;
    const deps = {
      db: t.db,
      extensionsDir: t.extensionsDir,
      vault: t.vault,
      fetch: t.fetchBag,
      approve: async () => {
        asked++;
        return true;
      },
    };
    await installFromRegistry(deps, { id: DEP, registry: "other" });
    const askedBefore = asked;
    expect(await refusalOf(installFromRegistry(deps, { id: ID, registry: "main" }))).toMatch(
      /^ERR_DEPENDENCY_SOURCE_MISMATCH /,
    );
    expect(asked).toBe(askedBefore);
    expect(installedIds(t.db)).toEqual([DEP]);
    expect(getExtensionSource(t.db, DEP)?.registry).toBe("other");
  });

  test("behavioural: a dependency's registry must already be added", async () => {
    const s = await remoteSetup({
      main: {
        [ID]: [
          {
            version: "1.0.0",
            dependsOn: { [DEP]: { range: "^1.0.0", registry: "https://nowhere.test/" } },
          },
        ],
      },
    });
    const { run, asked } = await installViaRpc(s, ID, "main");
    await expect(run).rejects.toThrow(/not one of your registries/);
    // No `registry.add` (nor any prompt at all) was raised: a manifest cannot add a trust root.
    expect(asked.map((a) => a.type)).not.toContain("registry.add");
    expect(asked).toEqual([]);
    const { listRegistries } = await import("../extensions/registry/registry-store.ts");
    expect(listRegistries(s.db).map((r) => r.name)).toEqual(["main"]);
    expect(installedIds(s.db)).toEqual([]);
    expect(s.urls.filter((u) => u.includes("nowhere.test"))).toEqual([]);
    // The refusal code, through the installer itself.
    const { installFromRegistry } = await import("../extensions/registry/install-from-registry.ts");
    const direct = installFromRegistry(
      {
        db: s.db,
        extensionsDir: s.extensionsDir,
        vault: s.vault,
        fetch: s.fetchBag,
        approve: async () => true,
      },
      { id: ID, registry: "main" },
    );
    expect(await refusalOf(direct)).toMatch(/^ERR_DEPENDENCY_REGISTRY_NOT_ADDED /);
  });

  test("behavioural: every package installed by a plan is in the approval", async () => {
    // Root -> DEP -> DEP2: two packages the owner never named. The approval request is the only
    // thing the owner answers, so each installed id must appear in its `plan`.
    const s = await remoteSetup({
      main: {
        [ID]: [{ version: "1.0.0", dependsOn: { [DEP]: "^1.0.0" } }],
        [DEP]: [{ version: "1.0.0", dependsOn: { [DEP2]: "^1.0.0" } }],
        [DEP2]: [{ version: "1.0.0" }],
      },
    });
    const asked: Array<{ plan?: ReadonlyArray<{ id: string }> }> = [];
    const { installFromRegistry } = await import("../extensions/registry/install-from-registry.ts");
    await installFromRegistry(
      {
        db: s.db,
        extensionsDir: s.extensionsDir,
        vault: s.vault,
        fetch: s.fetchBag,
        approve: async (request) => {
          asked.push(request as never);
          return true;
        },
      },
      { id: ID, registry: "main" },
    );
    expect(asked).toHaveLength(1);
    const approved = new Set((asked[0]?.plan ?? []).map((p) => p.id));
    const installed = installedIds(s.db);
    expect(installed).toHaveLength(3);
    for (const id of installed) expect(approved.has(id), id).toBe(true);
  });

  test("behavioural: an update's new dependency comes only from the registry its declaration resolves to, verified", async () => {
    // 1.2.0 adds DEP by bare range, so it resolves to the root's own registry. `other` carries the
    // same DEP under the same root key: a resolver pointed anywhere else would fetch it from there.
    const versions = {
      [ID]: [{ version: "1.0.0" }, { version: "1.2.0", dependsOn: { [DEP]: "^1.0.0" } }],
      [DEP]: [{ version: "1.0.0" }],
    };
    const { installFromRegistry } = await import("../extensions/registry/install-from-registry.ts");
    const { getExtensionSource } = await import("../extensions/registry/registry-store.ts");
    const { createAutoUpdateRuntime } = await import("../extensions/auto-update-init.ts");
    const { dispatchAutoUpdateRpc, _resetAutoUpdateMutexForTests } = await import(
      "../extensions/auto-update-rpc.ts"
    );
    async function updateWith(s: RemoteSetup, atGate: () => void) {
      await installFromRegistry(
        {
          db: s.db,
          extensionsDir: s.extensionsDir,
          vault: s.vault,
          fetch: s.fetchBag,
          approve: async () => true,
        },
        { id: ID, registry: "main", version: "1.0.0" },
      );
      const runtime = createAutoUpdateRuntime({
        db: s.db,
        vault: s.vault,
        extensionsDir: s.extensionsDir,
        dataDir: join(s.extensionsDir, "..", "data"),
        fetch: s.fetchBag,
        intervalHours: 24,
      });
      await runtime.deps.forcePoll();
      _resetAutoUpdateMutexForTests();
      return (await dispatchAutoUpdateRpc(
        "extension.update",
        { id: ID, toVersion: "1.2.0" },
        {
          ...runtime.deps,
          gate: async () => {
            atGate();
            return "proceed" as const;
          },
        },
      )) as { applied: boolean; reason?: string };
    }

    const s = await remoteSetup({ main: versions, other: { [DEP]: [{ version: "1.0.0" }] } });
    expect(await updateWith(s, () => {})).toMatchObject({ applied: true });
    expect(installedIds(s.db).sort()).toEqual([DEP, ID].sort());
    expect(getExtensionSource(s.db, DEP)?.registry).toBe("main");
    const forDep = s.urls.filter((u) => u.includes(`/extensions/${DEP}/`));
    expect(forDep.filter((u) => u.endsWith("/package.tgz"))).toEqual([
      `https://main.test/extensions/${DEP}/1.0.0/package.tgz`,
    ]);
    expect(forDep.length).toBeGreaterThan(1);
    for (const u of forDep) expect(u.startsWith("https://main.test/")).toBe(true);
    expect(s.urls.some((u) => u.startsWith("https://other.test/"))).toBe(false);

    // Verified: package bytes the signed index does not cover are refused at apply, and the update
    // installs nothing (the root stays at 1.0.0).
    const t = await remoteSetup({ main: versions });
    const tampered = await updateWith(t, () => {
      const pkg = join(t.extensionsDir, "..", "registry-main", "extensions", DEP, "1.0.0");
      writeFileSync(join(pkg, "package.tgz"), "tampered");
    });
    // Refused as a verification failure, after exactly one (ledgered) download of DEP's package:
    // the bytes were fetched, hash-checked and never installed.
    expect(tampered).toEqual({ applied: false, reason: "signature_failed" });
    const depPackageRows = t.db
      .query(
        "SELECT COUNT(*) AS n FROM egress_ledger WHERE method = 'registry.package' AND payload_summary LIKE ?",
      )
      .get(`%${DEP}%`) as { n: number };
    expect(depPackageRows.n).toBe(1);
    expect(installedIds(t.db)).toEqual([ID]);
    expect(existsSync(join(t.extensionsDir, DEP))).toBe(false);
    expect(
      (t.db.query("SELECT version FROM extension WHERE id = ?").get(ID) as { version: string })
        .version,
    ).toBe("1.0.0");
  });
});
