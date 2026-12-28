import { describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read, readDirFiles } from "../../test/helpers/security-invariants.ts";
import { readExt, setupI44 } from "./testing/i44-registry-verified-chain.test-helpers.ts";

describe("I44 — registry-sourced extension code arrives only through the verified chain, from its source registry", () => {
  setupI44();

  test("source pin: installExtensionFromLocalDirectory asks the owner before anything is staged", async () => {
    const doorSrc = await readExt("install-from-local.ts");
    const [, door = ""] = doorSrc.split(
      "export async function installExtensionFromLocalDirectory(",
    );
    expect(door).not.toBe("");
    const local = await readExt("install-from-local/plan-install.ts");
    const askAt = door.indexOf("await requireInstallApproval(");
    const installAt = door.indexOf("await installApprovedPlan(");
    expect(askAt).toBeGreaterThan(-1);
    expect(installAt).toBeGreaterThan(askAt);
    // `stage(` (a dependency's fetch-and-extract) exists once, inside the helper only the plan
    // installer calls — so it cannot run before the approval above.
    expect(local.match(/\.stage\(/g)).toHaveLength(1);
    const helperAt = local.indexOf("async function stageNewDependencies(");
    const helper = local.slice(helperAt, local.indexOf("\nasync function", helperAt + 1));
    expect(helper).toMatch(/\.stage\(/);
    // Its definition and two callers: the plan installer below, and the dependency half of an
    // update's already-approved plan (`installPlanDependencies`), whose approval is the update's
    // own `extension.autoUpdate` prompt (pinned after this list).
    expect(local.match(/\bstageNewDependencies\(/g)).toHaveLength(3);
    const planAt = local.indexOf("async function installApprovedPlan(");
    const planEnd = local.indexOf("\nexport ", planAt + 1);
    const plan = local.slice(planAt, planEnd);
    expect(plan.match(/await stageNewDependencies\(/g)).toHaveLength(1);
    expect(plan).not.toMatch(/requireInstallApproval/);
    const depsAt = local.indexOf("export async function installPlanDependencies(");
    expect(depsAt).toBeGreaterThan(planEnd - 1);
    const depsHalf = local.slice(depsAt, local.indexOf("\nexport ", depsAt + 1));
    expect(depsHalf.match(/await stageNewDependencies\(/g)).toHaveLength(1);
    expect(depsHalf).not.toMatch(/requireInstallApproval|installVerifiedRegistryPackage/);
    // The dependency half is reached only through the registry installer's update step, and that
    // step only from the update runtime's apply (after its re-verification, pinned below).
    const prod = (await readDirFiles("packages/gateway/src")).filter(
      (f) => !f.rel.endsWith(".test.ts"),
    );
    const namingHalf = prod
      .filter((f) => /\binstallPlanDependencies\b/.test(stripComments(f.contents)))
      .map((f) => f.rel)
      .sort();
    expect(namingHalf).toEqual([
      "extensions/install-from-local.ts",
      "extensions/install-from-local/plan-install.ts",
      "extensions/registry/install-from-registry.ts",
    ]);
    const registrySrc = stripComments(
      await read("packages/gateway/src/extensions/registry/install-from-registry.ts"),
    );
    expect(registrySrc.match(/\binstallPlanDependencies\(/g)).toHaveLength(1);
    // Exactly one definition and no in-module caller of the dependency half in install-from-local.ts,
    // and exactly one definition plus one call of the update step: a second caller fails the count.
    expect(local.match(/\binstallPlanDependencies\(/g)).toHaveLength(1);
    expect(local.match(/\bfunction installPlanDependencies\(/g)).toHaveLength(1);
    expect(registrySrc.match(/\binstallUpdateDependencies\(/g)).toHaveLength(1);
    expect(registrySrc.match(/\bfunction installUpdateDependencies\(/g)).toHaveLength(1);
    const stepAt = registrySrc.indexOf("export async function installUpdateDependencies(");
    expect(stepAt).toBeGreaterThan(-1);
    expect(registrySrc.indexOf("await installPlanDependencies(")).toBeGreaterThan(stepAt);
    const namingStep = prod
      .filter((f) => f.rel !== "extensions/registry/install-from-registry.ts")
      .filter((f) => /\binstallUpdateDependencies\b/.test(stripComments(f.contents)))
      .map((f) => f.rel);
    expect(namingStep).toEqual(["extensions/auto-update-init.ts"]);
    const initSrc = stripComments(
      await read("packages/gateway/src/extensions/auto-update-init.ts"),
    );
    expect(initSrc.match(/\binstallUpdateDependencies\(/g)).toHaveLength(1);
    expect(initSrc.match(/\binstallUpdateDependencies\b/g)).toHaveLength(2);
  });

  test("source pin: the migration engine's accept re-digests the stage, installs with the BUILTIN registry row, then checks the installed digest", async () => {
    // The engine is the second production caller of `installVerifiedRegistryPackage` (above). It
    // rebuilds the package from its stage rather than refetching, so what makes that install a
    // verified-chain install is this exact order, AFTER the owner's one `extension.migrate` answer.
    const src = stripComments(
      await read("packages/gateway/src/extensions/migration/migration-engine.ts"),
    );
    const stagedAt = src.indexOf("const installStaged = async (");
    const startAt = src.indexOf("const acceptLocked = async (");
    expect(stagedAt).toBeGreaterThan(-1);
    expect(startAt).toBeGreaterThan(stagedAt);
    // `installStaged` is the install half; `acceptLocked` is the order around it.
    const installHalf = src.slice(stagedAt, startAt);
    const accept = src.slice(startAt, src.indexOf("\n  return {", startAt));
    const consentAt = accept.indexOf("const approved = await consent(");
    const notApprovedAt = accept.indexOf('"ERR_EXTENSION_MIGRATION_NOT_APPROVED"');
    // (1) The stage is re-digested against the row's tree_digest after the prompt, and only then
    // is the install half called…
    const reDigestAt = accept.indexOf("\n    requireIntactStage(row);", notApprovedAt);
    const callAt = accept.indexOf("await installStaged(row, entry, builtinReg,");
    // (2) …the package carries the BUILT-IN registry row (never an owner registry) and is installed
    // through the verified install half, with the approver that exists only past the answer…
    const regAt = installHalf.indexOf("reg: builtinRegistryRow(db, reg),");
    const approverAt = installHalf.indexOf(
      "const approvedByMigrationConsent: ExtensionInstallApprover = () => Promise.resolve(true);",
    );
    const installAt = installHalf.indexOf(
      'await install(installDeps(reg, approvedByMigrationConsent), pkg, "stable", {',
    );
    // (3) …and the INSTALLED tree must carry the staged digest, in the row and in the result,
    // before the run grant is written.
    const installedAt = installHalf.indexOf(
      "installedRow?.tree_digest !== row.treeDigest || installed.treeDigest !== row.treeDigest",
    );
    const grantAt = accept.indexOf("await approveMigratedExtensionRun(");
    for (const at of [
      consentAt,
      notApprovedAt,
      reDigestAt,
      callAt,
      regAt,
      approverAt,
      installAt,
      installedAt,
      grantAt,
    ]) {
      expect(at).toBeGreaterThan(-1);
    }
    expect(notApprovedAt).toBeGreaterThan(consentAt);
    expect(reDigestAt).toBeGreaterThan(notApprovedAt);
    expect(callAt).toBeGreaterThan(reDigestAt);
    expect(approverAt).toBeGreaterThan(regAt);
    expect(installAt).toBeGreaterThan(Math.max(regAt, approverAt));
    expect(installedAt).toBeGreaterThan(installAt);
    expect(grantAt).toBeGreaterThan(callAt);
    // The registry handed to the install half IS the built-in config: `requireAcceptable` returns
    // `builtin` itself, `acceptLocked` destructures it, and nothing in `acceptLocked` installs
    // directly (a direct `install(` there would bypass the pinned order above).
    const acceptable = src.slice(src.indexOf("const requireAcceptable = ("), stagedAt);
    expect(acceptable).toContain("return { entry, reg: builtin };");
    expect(accept).toContain("const { entry, reg: builtinReg } = requireAcceptable(row);");
    expect(accept).not.toContain("await install(");
    // The re-digest is a real digest comparison against the row, through the extension store's own
    // digest function — not an existence check.
    const checkAt = src.indexOf("const checkStage = (row: MigrationRow): StageCheck => {");
    expect(checkAt).toBeGreaterThan(-1);
    const check = src.slice(checkAt, src.indexOf("\n  };", checkAt));
    expect(check).toContain("const live = digestOrNull(stagePath);");
    expect(check).toContain("live !== null && live === row.treeDigest");
    expect(src).toMatch(/return computeExtensionTreeDigest\(root\);/);
    expect(src).toContain(
      "const install = deps.installVerified ?? installVerifiedRegistryPackage;",
    );
  });

  test("M3: the migration engine's test seams are never named by production code outside the engine", async () => {
    // `installVerified` and `removeInstallTree` replace the verified install and the undo's removal.
    // The production constructor (`platform/migration-boot.ts`) builds the deps field by field, and
    // no other non-test gateway file may name either seam.
    const offenders = (await readDirFiles("packages/gateway/src"))
      .filter((f) => !f.rel.endsWith(".test.ts"))
      .filter((f) => f.rel !== "extensions/migration/migration-engine.ts")
      .filter((f) => /\b(?:installVerified|removeInstallTree)\b/.test(stripComments(f.contents)))
      .map((f) => f.rel);
    expect(offenders).toEqual([]);
    const boot = stripComments(await read("packages/gateway/src/platform/migration-boot.ts"));
    expect(boot).toMatch(/return createMigrationEngine\(\{/);
    expect(boot).not.toMatch(/\.\.\.\s*d\b/);
  });
});
