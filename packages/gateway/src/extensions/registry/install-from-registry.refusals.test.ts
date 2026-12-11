/**
 * Refusal and variant paths of `installVerifiedRegistryPackage` that the split tests leave out: a verified
 * manifest with no publisher (nothing is installed), an installed-only install (no resolver is built), and a
 * tampered staged tree (refused on the signed entry hash; no row, no source).
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { listExtensions } from "../../automation/extension-store.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { MockVault } from "../../vault/mock.ts";
import type { ExtensionInstallApprovalRequest } from "../install-from-local.ts";
import { buildTestRegistry } from "./__fixtures__/build-test-registry.ts";
import {
  fetchVerifiedRegistryPackage,
  type InstallFromRegistryDeps,
  installVerifiedRegistryPackage,
} from "./install-from-registry.ts";
import { getExtensionSource, insertRegistry } from "./registry-store.ts";

const ID = "com.example.tool";
const NOW = Date.parse("2026-10-18T12:00:00Z");

let db: Database;
let tmp: string;
let asked: ExtensionInstallApprovalRequest[];

beforeEach(async () => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 77);
  tmp = mkdtempSync(join(tmpdir(), "nimbus-instreg-refuse-"));
  asked = [];
  const reg = await buildTestRegistry(join(tmp, "registry"), {
    id: ID,
    versions: [{ version: "1.0.0" }],
  });
  insertRegistry(db, {
    name: "main",
    url: join(tmp, "registry"),
    rootKey: reg.rootKey,
    rootFingerprint: publisherKeyFingerprint(reg.rootKey),
    lastSequence: 0,
    lastGeneratedAt: "2026-10-01T00:00:00Z",
    addedAt: NOW,
    lastIndexSha256: null,
  });
});

afterEach(() => {
  db.close();
  rmSync(tmp, { recursive: true, force: true });
});

function deps(): InstallFromRegistryDeps {
  return {
    db,
    extensionsDir: join(tmp, "extensions"),
    vault: new MockVault(),
    fetch: {
      fetchFn: () => Promise.reject(new Error("unexpected network")),
      enforceAirGap: () => false,
      now: () => NOW,
      production: false,
      builtin: null,
    },
    approve: async (r: ExtensionInstallApprovalRequest) => {
      asked.push(r);
      return true;
    },
  };
}

describe("installVerifiedRegistryPackage - refusals", () => {
  test("a verified manifest that names no publisher is refused before the owner is asked", async () => {
    const pkg = await fetchVerifiedRegistryPackage(deps(), { id: ID }, join(tmp, "stage"));
    const { publisher: _dropped, ...manifest } = pkg.manifest;
    const headless = { ...pkg, manifest: manifest as typeof pkg.manifest };
    const e = await installVerifiedRegistryPackage(deps(), headless, "stable").then(
      () => undefined,
      (err: unknown) => err,
    );
    expect((e as { code?: string }).code).toBe("ERR_REGISTRY_MANIFEST_MISMATCH");
    expect((e as Error).message).toContain(`names no publisher`);
    expect(asked).toHaveLength(0);
    expect(listExtensions(db)).toHaveLength(0);
    expect(getExtensionSource(db, ID)).toBeUndefined();
  });

  test("an installed-only install of a package with no dependencies installs exactly that package", async () => {
    const pkg = await fetchVerifiedRegistryPackage(deps(), { id: ID }, join(tmp, "stage"));
    const out = await installVerifiedRegistryPackage(deps(), pkg, "stable", {
      dependencies: "installed-only",
    });
    expect(out.id).toBe(ID);
    expect(listExtensions(db).map((r) => r.id)).toEqual([ID]);
    expect(asked).toHaveLength(1);
    expect(getExtensionSource(db, ID)?.channel).toBe("stable");
  });

  test("a staged tree changed after verification is refused on the signed entry hash and leaves no row or source", async () => {
    const pkg = await fetchVerifiedRegistryPackage(deps(), { id: ID }, join(tmp, "stage"));
    writeFileSync(join(pkg.sourceRoot, "dist", "index.js"), "console.log('tampered');\n");
    const e = await installVerifiedRegistryPackage(deps(), pkg, "stable").then(
      () => undefined,
      (err: unknown) => err,
    );
    expect((e as { code?: string }).code).toBe("ERR_REGISTRY_HASH_MISMATCH");
    expect(listExtensions(db)).toHaveLength(0);
    expect(getExtensionSource(db, ID)).toBeUndefined();
  });
});
