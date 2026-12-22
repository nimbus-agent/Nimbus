import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  getExtensionKind,
  insertExtensionRow,
  isInstalledAsDependency,
} from "../../automation/extension-store.ts";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { forwardDeps } from "../dependency-store.ts";
import { getRunGrant, upsertRunGrant } from "../run-grant-store.ts";
import type { TestVersion } from "./__fixtures__/build-test-registry.ts";
import { installFromRegistry } from "./install-from-registry.ts";
import {
  DEP,
  ROOT,
  setupApprovedUpdate,
  setupInstallFromRegistryPlanUpdateTests,
} from "./testing/install-from-registry-plan-update.test-helpers.ts";

const fixture = setupInstallFromRegistryPlanUpdateTests();
const { deps } = fixture;

describe("an approved update installs the packages it adds (production wiring)", () => {
  const PACK_ROOT_VERSIONS: TestVersion[] = [
    { version: "1.0.0" },
    { version: "1.2.0", starterPack: true, dependsOn: { [DEP]: "^1.0.0" } },
  ];

  const { runtime, installedRoot, update, versionOf, packageRowsFor, expectNothingAdded } =
    setupApprovedUpdate(fixture);

  /** The detected ROOT@1.2.0 update and the runtime that detected it. */
  async function detected() {
    const rt = runtime();
    await rt.deps.forcePoll();
    const cached = rt.deps.cache.get(ROOT);
    if (cached === undefined) throw new Error("no update detected");
    return { rt, cached };
  }

  test("an update to a starter pack installs its members and drops the grant", async () => {
    // The row's kind column (and the pack's grant drop) needs the current schema.
    runIndexedSchemaMigrations(fixture.db, CURRENT_SCHEMA_VERSION);
    await installedRoot(PACK_ROOT_VERSIONS);
    upsertRunGrant(fixture.db, {
      extension_id: ROOT,
      service_id: "ext_update_pack",
      version: "1.0.0",
      tree_digest: "c".repeat(64),
      permissions_json: "{}",
      model_access: 0,
      approved_at: 1,
      credentials_json: "{}",
    });
    const { result } = await update();
    expect(result).toMatchObject({
      applied: true,
      addedPackages: [{ id: DEP, version: "1.0.0", kind: "extension" }],
    });
    expect(versionOf(ROOT)).toBe("1.2.0");
    expect(getExtensionKind(fixture.db, ROOT)).toBe("starter-pack");
    expect(getRunGrant(fixture.db, ROOT)).toBeNull();
    expect(isInstalledAsDependency(fixture.db, DEP)).toBe(true);
    expect(forwardDeps(fixture.db, ROOT)).toEqual([{ id: DEP, range: "^1.0.0", registry: "main" }]);
  });

  test("an update that declares dependencies is refused when applied without an approved plan", async () => {
    await installedRoot();
    const { rt, cached } = await detected();
    await expect(rt.deps.performUpgrade(cached)).rejects.toThrow(
      /^update_conflicts: .*no approved plan/,
    );
    expectNothingAdded();
  });

  test("a plan solved from other dependencies than the re-verified manifest declares is refused", async () => {
    await installedRoot();
    const { rt, cached } = await detected();
    // The plan is solved as if 1.2.0 declared nothing; the manifest re-verified at apply declares DEP.
    const { dependsOn: _declared, ...withoutDeps } = cached;
    const plan = await rt.deps.planUpdate(withoutDeps);
    expect(plan.addedPackages).toEqual([]);
    await expect(rt.deps.performUpgrade(cached, plan)).rejects.toThrow(
      /^update_conflicts: .*not the ones the approved plan was solved from/,
    );
    expectNothingAdded();
  });

  test("a package installed by someone else since the plan is refused and left in place", async () => {
    await installedRoot();
    const { rt, cached } = await detected();
    const plan = await rt.deps.planUpdate(cached);
    expect(plan.addedPackages.map((p) => p.id)).toEqual([DEP]);
    await installFromRegistry(deps(), { id: DEP });
    await expect(rt.deps.performUpgrade(cached, plan)).rejects.toThrow(
      /^update_conflicts: .*ERR_REGISTRY_INSTALL_REFUSED.*is already installed; the plan that would install/,
    );
    expect(versionOf(ROOT)).toBe("1.0.0");
    // The owner's own install of DEP is untouched by the refusal.
    expect(versionOf(DEP)).toBe("1.0.0");
    expect(isInstalledAsDependency(fixture.db, DEP)).toBe(false);
  });

  test("a package that appears while the dependencies are staged is an install race, not a signature failure", async () => {
    await installedRoot();
    const depDir = join(fixture.tmp, "extensions", DEP);
    const { result } = await update(() => {
      // After the up-front existence check: DEP's directory appears while its package downloads.
      fixture.beforeServe = (url) => {
        if (url.includes(`/extensions/${DEP}/`) && url.endsWith("/package.tgz")) {
          mkdirSync(depDir, { recursive: true });
        }
      };
    });
    expect(packageRowsFor(DEP)).toBe(1);
    expect(result).toEqual({ applied: false, reason: "update_conflicts" });
    expect(versionOf(ROOT)).toBe("1.0.0");
    expect(versionOf(DEP)).toBeUndefined();
    // Not this install's to remove: it never created that directory.
    expect(existsSync(depDir)).toBe(true);
  });

  test("a directory no row owns that appears while staging is named as a leftover", async () => {
    await installedRoot();
    const depDir = join(fixture.tmp, "extensions", DEP);
    const { rt, cached } = await detected();
    const plan = await rt.deps.planUpdate(cached);
    fixture.beforeServe = (url) => {
      if (url.includes(`/extensions/${DEP}/`) && url.endsWith("/package.tgz")) {
        mkdirSync(depDir, { recursive: true });
      }
    };
    await expect(rt.deps.performUpgrade(cached, plan)).rejects.toThrow(
      `a directory from an earlier failed install is in the way at ${depDir}; remove it and retry`,
    );
    expect(versionOf(ROOT)).toBe("1.0.0");
    expect(existsSync(depDir)).toBe(true);
  });

  test("a directory a row owns that appears while staging is still an install race", async () => {
    await installedRoot();
    const depDir = join(fixture.tmp, "extensions", DEP);
    const { rt, cached } = await detected();
    const plan = await rt.deps.planUpdate(cached);
    fixture.beforeServe = (url) => {
      if (url.includes(`/extensions/${DEP}/`) && url.endsWith("/package.tgz")) {
        mkdirSync(depDir, { recursive: true });
        insertExtensionRow(fixture.db, {
          id: DEP,
          version: "1.0.0",
          install_path: depDir,
          manifest_hash: "m",
          entry_hash: "e",
          installed_at: 1,
          last_verified_at: 1,
        });
      }
    };
    await expect(rt.deps.performUpgrade(cached, plan)).rejects.toThrow(
      `${DEP} was installed while this plan was being installed`,
    );
    expect(versionOf(ROOT)).toBe("1.0.0");
  });

  test("a dependency directory left by an earlier failed install is named as a leftover, never as installed", async () => {
    await installedRoot();
    const depDir = join(fixture.tmp, "extensions", DEP);
    const { rt, cached } = await detected();
    const plan = await rt.deps.planUpdate(cached);
    mkdirSync(depDir, { recursive: true });
    let err: unknown;
    try {
      await rt.deps.performUpgrade(cached, plan);
    } catch (e) {
      err = e;
    }
    expect(String(err)).toContain(
      `a directory from an earlier failed install is in the way at ${depDir}; remove it and retry`,
    );
    expect(String(err)).not.toContain("is already installed");
    expect(versionOf(ROOT)).toBe("1.0.0");
    expect(existsSync(depDir)).toBe(true);
  });

  test("a dependent that came to pin the root since the plan refuses the apply", async () => {
    const OTHER = "com.example.other";
    await installedRoot(undefined, {
      [OTHER]: [{ version: "1.0.0", dependsOn: { [ROOT]: "~1.0.0" } }],
    });
    const { rt, cached } = await detected();
    const plan = await rt.deps.planUpdate(cached);
    await installFromRegistry(deps(), { id: OTHER });
    await expect(rt.deps.performUpgrade(cached, plan)).rejects.toThrow(/^update_conflicts: /);
    expect(versionOf(ROOT)).toBe("1.0.0");
    expect(versionOf(DEP)).toBeUndefined();
  });
});
