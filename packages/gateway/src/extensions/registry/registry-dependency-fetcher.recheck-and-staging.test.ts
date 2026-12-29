import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RegistryError } from "@nimbus-dev/registry-format";
import { sha256Hex } from "../../util/sha256-hex.ts";
import { OfflineDependencyResolutionError } from "../dependency-errors.ts";
import {
  buildMultiExtensionRegistry,
  type TestVersion,
} from "./__fixtures__/build-test-registry.ts";
import { BUILTIN_REGISTRY_NAME } from "./builtin-registry.ts";
import { installFromRegistry } from "./install-from-registry.ts";
import type { RegistryDependencyResolver } from "./registry-dependency-fetcher.ts";
import {
  ONE,
  ROOT_ID,
  rejectionOf,
  rootNeeding,
  setupRegistryDependencyFetcherTests,
  solve,
} from "./testing/registry-dependency-fetcher.test-helpers.ts";

const fixture = setupRegistryDependencyFetcherTests();
const { served, addRegistry, deps, ledger, resolverFor } = fixture;

describe("createRegistryDependencyResolver (installed manifests are re-checked)", () => {
  function installedRow(id: string): { install_path: string } {
    return fixture.db.query("SELECT install_path FROM extension WHERE id = ?").get(id) as {
      install_path: string;
    };
  }

  async function installDep(): Promise<{ r: RegistryDependencyResolver; manifestPath: string }> {
    await addRegistry("main", { "com.dep": ONE });
    await installFromRegistry(deps(), { id: "com.dep" });
    const manifestPath = join(installedRow("com.dep").install_path, "nimbus.extension.json");
    return { r: resolverFor("main"), manifestPath };
  }

  test("an installed manifest whose bytes changed is refused", async () => {
    const { r, manifestPath } = await installDep();
    writeFileSync(manifestPath, `${readFileSync(manifestPath, "utf8")}\n`);
    const e = await rejectionOf(r.fetcher.fetchManifest("com.dep", "1.0.0", r.rootSource));
    expect((e as RegistryError).code).toBe("ERR_REGISTRY_MANIFEST_INVALID");
    expect((e as RegistryError).message).toContain("no longer matches");
  });

  test("an installed copy with no manifest is refused", async () => {
    const { r, manifestPath } = await installDep();
    rmSync(manifestPath);
    const e = await rejectionOf(r.fetcher.fetchManifest("com.dep", "1.0.0", r.rootSource));
    expect((e as RegistryError).message).toContain("has no manifest");
  });

  test("an installed manifest that matches its hash but does not parse is refused", async () => {
    const { r, manifestPath } = await installDep();
    const bytes = Buffer.from("{ not json");
    writeFileSync(manifestPath, bytes);
    fixture.db.run("UPDATE extension SET manifest_hash = ? WHERE id = ?", [
      sha256Hex(bytes),
      "com.dep",
    ]);
    const e = await rejectionOf(r.fetcher.fetchManifest("com.dep", "1.0.0", r.rootSource));
    expect((e as RegistryError).message).toContain("has an unreadable manifest");
  });

  test("a locally installed copy satisfies a node that names no registry", async () => {
    const { r } = await installDep();
    fixture.db.run(
      "UPDATE extension SET source_registry = NULL, source_root_fingerprint = NULL WHERE id = ?",
      ["com.dep"],
    );
    expect(await r.fetcher.fetchManifest("com.dep", "1.0.0", null)).toMatchObject({
      id: "com.dep",
      version: "1.0.0",
    });
    expect(ledger("registry.manifest")).toBe(1);
  });
});

describe("createRegistryDependencyResolver under air gap", () => {
  const DEP = "com.dep";

  /** The built-in registry, served remotely at `https://official.test/`, carrying `exts`. */
  async function serveBuiltin(exts: Record<string, TestVersion[]>): Promise<void> {
    const dir = join(fixture.tmp, "official");
    const built = await buildMultiExtensionRegistry(dir, exts);
    served.set("official", dir);
    fixture.builtin = { url: "https://official.test/", rootKey: built.rootKey };
  }

  /** A root in a LOCAL owner registry (it answers under air gap) needing DEP from the official one. */
  async function addLocalRoot(): Promise<void> {
    await addRegistry(
      "main",
      {
        [ROOT_ID]: [
          {
            version: "1.0.0",
            dependsOn: { [DEP]: { range: "^1.0.0", registry: "nimbus-official" } },
          },
        ],
      },
      {},
      { local: true },
    );
  }

  test("an installed official dependency is reused with zero requests", async () => {
    await serveBuiltin({ [DEP]: ONE });
    await installFromRegistry(deps(), { id: DEP, registry: BUILTIN_REGISTRY_NAME });
    await addLocalRoot();
    fixture.airGapped = true;
    const before = ledger();
    fixture.fetchCalls = 0;
    const installed = await installFromRegistry(deps(), { id: ROOT_ID, registry: "main" });
    expect(installed).toMatchObject({ id: ROOT_ID, version: "1.0.0" });
    expect(ledger()).toBe(before);
    expect(fixture.fetchCalls).toBe(0);
    const row = fixture.db.query("SELECT version FROM extension WHERE id = ?").get(ROOT_ID);
    expect(row).toEqual({ version: "1.0.0" });
  });

  test("an official dependency that is not installed is refused as air gap, never offline", async () => {
    await serveBuiltin({ [DEP]: ONE });
    await addLocalRoot();
    fixture.airGapped = true;
    const e = await rejectionOf(installFromRegistry(deps(), { id: ROOT_ID, registry: "main" }));
    expect(e).toBeInstanceOf(RegistryError);
    expect((e as RegistryError).code).toBe("ERR_REGISTRY_AIR_GAP");
    expect(e).not.toBeInstanceOf(OfflineDependencyResolutionError);
    expect(ledger()).toBe(0);
  });

  test("a dependency installed from another registry is still a source mismatch", async () => {
    await serveBuiltin({ [DEP]: ONE });
    await addRegistry("other", { [DEP]: ONE });
    await installFromRegistry(deps(), { id: DEP, registry: "other" });
    await addLocalRoot();
    fixture.airGapped = true;
    const before = ledger();
    fixture.fetchCalls = 0;
    const e = await rejectionOf(installFromRegistry(deps(), { id: ROOT_ID, registry: "main" }));
    expect((e as RegistryError).code).toBe("ERR_DEPENDENCY_SOURCE_MISMATCH");
    expect(ledger()).toBe(before);
    expect(fixture.fetchCalls).toBe(0);
  });

  test("an air-gapped owner registry refuses with the air-gap code, not as offline", async () => {
    await addRegistry("main", { [DEP]: ONE });
    fixture.airGapped = true;
    const e = await rejectionOf(
      solve(resolverFor("main"), rootNeeding({ [DEP]: { range: "^1.0.0" } })),
    );
    expect(e).toBeInstanceOf(RegistryError);
    expect((e as RegistryError).code).toBe("ERR_REGISTRY_AIR_GAP");
    expect(e).not.toBeInstanceOf(OfflineDependencyResolutionError);
    expect(ledger()).toBe(0);
  });
});

describe("RegistryDependencyResolver.stage (phase 2: packages, after approval)", () => {
  test("stage verifies each package against the index and extracts it", async () => {
    await addRegistry("main", { "com.a": ONE, "com.b": ONE });
    const r = resolverFor("main");
    await solve(r, rootNeeding({ "com.a": { range: "^1.0.0" }, "com.b": { range: "^1.0.0" } }));
    expect(ledger("registry.package")).toBe(0);
    const staged = await r.stage(
      [
        { id: "com.a", version: "1.0.0" },
        { id: "com.b", version: "1.0.0" },
      ],
      join(fixture.tmp, "stage"),
    );
    expect(staged.map((s) => s.id)).toEqual(["com.a", "com.b"]);
    for (const s of staged) {
      const m = JSON.parse(readFileSync(join(s.sourceRoot, "nimbus.extension.json"), "utf8"));
      expect(m.id).toBe(s.id);
      expect(existsSync(join(s.sourceRoot, "dist", "index.js"))).toBe(true);
    }
    expect(staged[0]?.sourceRoot).not.toBe(staged[1]?.sourceRoot);
    expect(ledger("registry.package")).toBe(2);
  });

  test("stage refuses a package whose bytes differ from the signed hash", async () => {
    const dir = await addRegistry("main", { "com.dep": ONE });
    const r = resolverFor("main");
    await solve(r, rootNeeding({ "com.dep": { range: "^1.0.0" } }));
    const p = join(dir, "extensions", "com.dep", "1.0.0", "package.tgz");
    const bytes = readFileSync(p);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
    writeFileSync(p, bytes);
    const e = await rejectionOf(
      r.stage([{ id: "com.dep", version: "1.0.0" }], join(fixture.tmp, "stage")),
    );
    expect((e as RegistryError).code).toBe("ERR_REGISTRY_HASH_MISMATCH");
  });

  test("stage refuses a node phase 1 never verified", async () => {
    await addRegistry("main", { "com.dep": ONE });
    const r = resolverFor("main");
    const e = await rejectionOf(
      r.stage([{ id: "com.dep", version: "1.0.0" }], join(fixture.tmp, "stage")),
    );
    expect(e).toBeInstanceOf(RegistryError);
    expect(ledger()).toBe(0);
  });
});
