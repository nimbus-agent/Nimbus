import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RegistryError } from "@nimbus-dev/registry-format";
import { isInstalledAsDependency, listExtensions } from "../../automation/extension-store.ts";
import { consentDisplayPayload } from "../../engine/executor.ts";
import { forwardDeps } from "../dependency-store.ts";
import {
  type ExtensionInstallApprovalRequest,
  installExtensionFromLocalDirectory,
  rollbackFailuresOf,
} from "../install-from-local.ts";
import { decodeBase64 } from "../verify-signature.ts";
import {
  fetchVerifiedRegistryPackage,
  installFromRegistry,
  installVerifiedRegistryPackage,
} from "./install-from-registry.ts";
import {
  createRegistryDependencyResolver,
  type RegistryDependencyResolver,
} from "./registry-dependency-fetcher.ts";
import { getExtensionSource } from "./registry-store.ts";
import {
  codeOf,
  DEP,
  DEP2,
  ID,
  setupDependencyPlan,
  setupInstallFromRegistryTests,
} from "./testing/install-from-registry.test-helpers.ts";

const fixture = setupInstallFromRegistryTests();

describe("installFromRegistry installs a dependency plan", () => {
  const PLAN_PREFIX = "nimbus-plan-";

  const suite = setupDependencyPlan(fixture);
  const { addRemote, planDeps, mainWithDep, installedIds } = suite;

  /** Staging happened under `planRoot` (one plan directory), and nothing of it is left. */
  function expectPlanStagingUsedAndRemoved(): void {
    expect(suite.stagingWhileFetching.length).toBeGreaterThan(0);
    for (const entries of suite.stagingWhileFetching) {
      expect(entries).toHaveLength(1);
      expect(entries[0]?.startsWith(PLAN_PREFIX)).toBe(true);
    }
    expect(readdirSync(suite.planRoot)).toEqual([]);
  }

  const egressRows = (): number =>
    (fixture.db.query("SELECT COUNT(*) AS n FROM egress_ledger").get() as { n: number }).n;

  test("an explicit registry install of a dependency promotes it", async () => {
    await mainWithDep();
    await installFromRegistry(planDeps(), { id: ID, registry: "main" });
    expect(isInstalledAsDependency(fixture.db, DEP)).toBe(true);
    const rowBefore = listExtensions(fixture.db).find((r) => r.id === DEP);
    const ledgerBefore = egressRows();
    suite.urls = [];
    fixture.asked = [];
    const out = await installFromRegistry(planDeps(), { id: DEP });
    expect(out).toEqual({
      id: DEP,
      version: "1.0.0",
      promoted: true,
      sourceRegistry: "main",
      channel: "stable",
    });
    expect(suite.urls).toEqual([]);
    expect(egressRows()).toBe(ledgerBefore);
    expect(fixture.asked).toHaveLength(0);
    expect(isInstalledAsDependency(fixture.db, DEP)).toBe(false);
    // Only the marker moved: the installed copy and its edges are untouched.
    expect(listExtensions(fixture.db).find((r) => r.id === DEP)).toEqual(rowBefore);
    expect(forwardDeps(fixture.db, ID)).toEqual([{ id: DEP, range: "^1.0.0", registry: "main" }]);
  });

  test("a registry install naming the dependency's own registry, version and channel promotes it", async () => {
    await mainWithDep();
    await installFromRegistry(planDeps(), { id: ID, registry: "main" });
    const out = await installFromRegistry(planDeps(), {
      id: DEP,
      registry: "main",
      version: "1.0.0",
      channel: "stable",
    });
    expect(out).toEqual({
      id: DEP,
      version: "1.0.0",
      promoted: true,
      sourceRegistry: "main",
      channel: "stable",
    });
    expect(isInstalledAsDependency(fixture.db, DEP)).toBe(false);
  });

  test("a registry install of a dependency asking another version, registry or channel is still refused", async () => {
    await mainWithDep();
    await installFromRegistry(planDeps(), { id: ID, registry: "main" });
    suite.urls = [];
    for (const req of [
      { id: DEP, version: "2.0.0" },
      { id: DEP, registry: "other" },
      { id: DEP, channel: "beta" as const },
    ]) {
      expect(await codeOf(installFromRegistry(planDeps(), req))).toBe(
        "ERR_REGISTRY_ALREADY_INSTALLED",
      );
    }
    expect(suite.urls).toEqual([]);
    expect(isInstalledAsDependency(fixture.db, DEP)).toBe(true);
  });

  test("a dependency with no recorded registry source is never promoted by a registry install", async () => {
    await mainWithDep();
    await installFromRegistry(planDeps(), { id: ID, registry: "main" });
    fixture.db.run(
      "UPDATE extension SET source_registry = NULL, source_root_fingerprint = NULL, source_channel = NULL WHERE id = ?",
      [DEP],
    );
    expect(getExtensionSource(fixture.db, DEP)).toBeUndefined();
    const ledgerBefore = egressRows();
    suite.urls = [];
    fixture.asked = [];
    expect(await codeOf(installFromRegistry(planDeps(), { id: DEP }))).toBe(
      "ERR_REGISTRY_ALREADY_INSTALLED",
    );
    expect(suite.urls).toEqual([]);
    expect(egressRows()).toBe(ledgerBefore);
    expect(fixture.asked).toHaveLength(0);
    expect(isInstalledAsDependency(fixture.db, DEP)).toBe(true);
  });

  test("an explicit install of an explicitly installed package is still refused", async () => {
    await mainWithDep();
    await installFromRegistry(planDeps(), { id: ID, registry: "main" });
    const ledgerBefore = egressRows();
    fixture.asked = [];
    expect(await codeOf(installFromRegistry(planDeps(), { id: ID }))).toBe(
      "ERR_REGISTRY_ALREADY_INSTALLED",
    );
    expect(egressRows()).toBe(ledgerBefore);
    expect(fixture.asked).toHaveLength(0);
    expect(isInstalledAsDependency(fixture.db, ID)).toBe(false);
  });

  test("declining installs nothing", async () => {
    await mainWithDep();
    await expect(
      installFromRegistry(planDeps(false), { id: ID, registry: "main" }),
    ).rejects.toThrow("ERR_EXTENSION_INSTALL_NOT_APPROVED");
    expect(fixture.asked).toHaveLength(1);
    expect(installedIds()).toEqual([]);
    expect(existsSync(join(fixture.extensionsDir, DEP))).toBe(false);
    expect(existsSync(join(fixture.extensionsDir, ID))).toBe(false);
    // Nothing is staged for a declined plan.
    expect(readdirSync(suite.planRoot)).toEqual([]);
    // The dependency's package is fetched only after approval.
    expect(suite.urls.filter((u) => u.includes(`${DEP}/1.0.0/package.tgz`))).toEqual([]);
  });

  test("a dependency package that fails its hash after approval installs nothing", async () => {
    const dir = await mainWithDep();
    const p = join(dir, "extensions", DEP, "1.0.0", "package.tgz");
    const bytes = readFileSync(p);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
    writeFileSync(p, bytes);
    expect(await codeOf(installFromRegistry(planDeps(), { id: ID, registry: "main" }))).toBe(
      "ERR_REGISTRY_HASH_MISMATCH",
    );
    expect(fixture.asked).toHaveLength(1);
    expect(installedIds()).toEqual([]);
    expect(existsSync(join(fixture.extensionsDir, DEP))).toBe(false);
    expect(existsSync(join(fixture.extensionsDir, ID))).toBe(false);
    expectPlanStagingUsedAndRemoved();
  });

  test("a root whose entry hash mismatches after its dependency installed rolls the dependency back", async () => {
    await mainWithDep();
    const d = planDeps();
    const pkg = await fetchVerifiedRegistryPackage(
      d,
      { id: ID, registry: "main" },
      join(fixture.tmp, "stage-root"),
    );
    expect(
      await codeOf(
        installVerifiedRegistryPackage(d, { ...pkg, entryHash: "0".repeat(64) }, "stable"),
      ),
    ).toBe("ERR_REGISTRY_HASH_MISMATCH");
    expect(fixture.asked).toHaveLength(1);
    expect(listExtensions(fixture.db)).toEqual([]);
    expect(forwardDeps(fixture.db, ID)).toEqual([]);
    expect(forwardDeps(fixture.db, DEP)).toEqual([]);
    expect(existsSync(join(fixture.extensionsDir, DEP))).toBe(false);
    expect(existsSync(join(fixture.extensionsDir, ID))).toBe(false);
  });

  test("a rollback step that fails is reported on the original error, and the other steps still run", async () => {
    await mainWithDep();
    const d = planDeps();
    const pkg = await fetchVerifiedRegistryPackage(
      d,
      { id: ID, registry: "main" },
      join(fixture.tmp, "stage-root"),
    );
    // Every rollback `clearDeps` now throws; nothing before the rollback reads this table.
    fixture.db.run("DROP TABLE extension_dependency");
    let err: unknown;
    try {
      await installVerifiedRegistryPackage(d, { ...pkg, entryHash: "0".repeat(64) }, "stable");
    } catch (e) {
      err = e;
    }
    // The original refusal stays the primary error: same class, same code.
    expect(err).toBeInstanceOf(RegistryError);
    expect((err as RegistryError).code).toBe("ERR_REGISTRY_HASH_MISMATCH");
    expect(rollbackFailuresOf(err).map((f) => [f.step, f.id])).toEqual([
      ["clearDeps", ID],
      ["clearDeps", DEP],
    ]);
    expect((err as Error).cause).toBeInstanceOf(AggregateError);
    // The row deletion and the directory removal ran anyway.
    expect(listExtensions(fixture.db)).toEqual([]);
    expect(existsSync(join(fixture.extensionsDir, DEP))).toBe(false);
    expect(existsSync(join(fixture.extensionsDir, ID))).toBe(false);
  });

  test("a failure installing the second dependency removes the first one's row and directory", async () => {
    await addRemote("main", {
      [ID]: [{ version: "1.0.0", dependsOn: { [DEP]: "^1.0.0", [DEP2]: "^1.0.0" } }],
      [DEP]: [{ version: "1.0.0" }],
      [DEP2]: [{ version: "1.0.0" }],
    });
    const d = planDeps();
    const pkg = await fetchVerifiedRegistryPackage(
      d,
      { id: ID, registry: "main" },
      join(fixture.tmp, "stage-root"),
    );
    const resolver = createRegistryDependencyResolver(d, {
      reg: pkg.reg,
      channel: "stable",
      ...(pkg.index === undefined ? {} : { index: pkg.index }),
    });
    const stagedIds: string[] = [];
    const tampering: RegistryDependencyResolver = {
      ...resolver,
      async stage(nodes, intoDir) {
        const staged = await resolver.stage(nodes, intoDir);
        stagedIds.push(...staged.map((s) => s.id));
        // The second dependency's staged manifest no longer matches its signature: I16 fails at install.
        const second = staged[1];
        if (second === undefined) throw new Error("expected two staged dependencies");
        const mfPath = join(second.sourceRoot, "nimbus.extension.json");
        const mf = JSON.parse(readFileSync(mfPath, "utf8")) as Record<string, unknown>;
        writeFileSync(mfPath, JSON.stringify({ ...mf, name: "tampered" }));
        return staged;
      },
    };
    await expect(
      installExtensionFromLocalDirectory({
        db: fixture.db,
        extensionsDir: fixture.extensionsDir,
        sourcePath: pkg.sourceRoot,
        vault: fixture.vault,
        publisherKey: decodeBase64(pkg.publisherKey),
        sourceRegistry: "main",
        rootFingerprint: pkg.rootFingerprint,
        approve: async (r) => {
          fixture.asked.push(r);
          return true;
        },
        registryPlan: { resolver: tampering, channel: "stable" },
        expectedRootEntryHash: pkg.entryHash,
      }),
    ).rejects.toThrow();
    // It was the second dependency's I16 check, at install, that refused.
    const failed = fixture.db
      .query("SELECT action_json FROM audit_log WHERE action_type = 'extension.signature_failed'")
      .all() as { action_json: string }[];
    expect(failed.map((r) => (JSON.parse(r.action_json) as { id: string }).id)).toEqual([DEP2]);
    expect(stagedIds).toEqual([DEP, DEP2]);
    expect(fixture.asked).toHaveLength(1);
    expect(listExtensions(fixture.db)).toEqual([]);
    expect(existsSync(join(fixture.extensionsDir, DEP))).toBe(false);
    expect(existsSync(join(fixture.extensionsDir, DEP2))).toBe(false);
    expect(existsSync(join(fixture.extensionsDir, ID))).toBe(false);
  });

  test("a newly installed dependency with no verified record is refused before the prompt", async () => {
    await mainWithDep();
    const d = planDeps();
    const pkg = await fetchVerifiedRegistryPackage(
      d,
      { id: ID, registry: "main" },
      join(fixture.tmp, "stage-root"),
    );
    const resolver = createRegistryDependencyResolver(d, {
      reg: pkg.reg,
      channel: "stable",
      ...(pkg.index === undefined ? {} : { index: pkg.index }),
    });
    // The solve still plans the dependency, but its verified record is gone: the prompt would
    // otherwise fall back to no publisher and no permissions, understating what is installed.
    const forgetful: RegistryDependencyResolver = { ...resolver, verified: () => undefined };
    let err: unknown;
    try {
      await installExtensionFromLocalDirectory({
        db: fixture.db,
        extensionsDir: fixture.extensionsDir,
        sourcePath: pkg.sourceRoot,
        vault: fixture.vault,
        publisherKey: decodeBase64(pkg.publisherKey),
        sourceRegistry: "main",
        rootFingerprint: pkg.rootFingerprint,
        approve: async (r) => {
          fixture.asked.push(r);
          return true;
        },
        registryPlan: { resolver: forgetful, channel: "stable" },
        expectedRootEntryHash: pkg.entryHash,
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RegistryError);
    expect((err as RegistryError).code).toBe("ERR_REGISTRY_INSTALL_REFUSED");
    expect((err as RegistryError).message).toContain(`${DEP}@1.0.0`);
    expect(fixture.asked).toHaveLength(0);
    expect(listExtensions(fixture.db)).toEqual([]);
  });

  test("the consent display shows every plan field unredacted", async () => {
    await mainWithDep();
    await installFromRegistry(planDeps(), { id: ID, registry: "main" });
    const shown = consentDisplayPayload({
      type: "extension.install",
      payload: { ...(fixture.asked[0] as ExtensionInstallApprovalRequest) },
    });
    expect(JSON.stringify(shown?.["plan"])).not.toContain("[REDACTED]");
    expect(JSON.stringify(shown?.["planPermissions"])).not.toContain("[REDACTED]");
    expect(JSON.stringify(shown)).not.toContain("[REDACTED]");
    expect(shown?.["plan"]).toEqual(fixture.asked[0]?.plan);
    expect(shown?.["planText"]).toBeUndefined();
  });
});
