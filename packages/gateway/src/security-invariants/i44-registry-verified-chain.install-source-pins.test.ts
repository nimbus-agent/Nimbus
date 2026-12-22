import { describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read, readDirFiles } from "../../test/helpers/security-invariants.ts";
import { readExt, setupI44 } from "./testing/i44-registry-verified-chain.test-helpers.ts";

describe("I44 — registry-sourced extension code arrives only through the verified chain, from its source registry", () => {
  setupI44();

  test("source pin: install-from-registry resolves through verified indexes, checks the package hash and the I16 signature, then installs", async () => {
    const src = stripComments(
      await read("packages/gateway/src/extensions/registry/install-from-registry.ts"),
    );
    // Each function's body, bounded at the next top-level export, so a later function cannot
    // satisfy another's order checks.
    const bodyOf = (code: string, header: string): string => {
      const at = code.indexOf(header);
      expect(at, header).toBeGreaterThan(-1);
      const next = code.indexOf("\nexport ", at + 1);
      return code.slice(at, next === -1 ? undefined : next);
    };
    // (1) The composition: installFromRegistry fetches-and-verifies, THEN installs that package.
    const compose = bodyOf(src, "export async function installFromRegistry(");
    const composeFetchAt = compose.indexOf("const pkg = await fetchVerifiedRegistryPackage(");
    const composeInstallAt = compose.indexOf("await installVerifiedRegistryPackage(deps, shown,");
    expect(composeFetchAt).toBeGreaterThan(-1);
    expect(composeInstallAt).toBeGreaterThan(composeFetchAt);
    // (2) The fetch half: resolve through verified indexes, then the manifest, the package hash, the
    // I16 signature and the Vault key check, ALL before a byte is written or extracted and before
    // the verified package is handed back.
    // The verified chain install shares with an author's clone (`fetchVerifiedPackageBytes`): the
    // installed-id refusal comes BEFORE it, the key decision and extraction AFTER it.
    const fetchBody = bodyOf(src, "export async function fetchVerifiedRegistryPackage(");
    const installedAt = fetchBody.indexOf('"ERR_REGISTRY_ALREADY_INSTALLED"');
    const sharedAt = fetchBody.indexOf("await fetchVerifiedPackageBytes(fetchDeps, deps.db, req)");
    const shared = bodyOf(src, "export async function fetchVerifiedPackageBytes(");
    const resolveAt = shared.indexOf("await resolveRegistryEntry(");
    const blockedAt = shared.indexOf("assertNotBlocked(db, subjectAt(version));");
    const manifestAt = shared.indexOf("await fetchRegistryManifest(");
    // The package fetch refuses bytes the index did not sign, and extraction writes the first byte;
    // both live in registry-package-stage.ts, shared with the dependency resolver (pinned below).
    const shaAt = shared.indexOf(
      "await fetchHashedPackage(fetchDeps, reg, req.id, version, vEntry)",
    );
    const sigAt = shared.indexOf("await verifyRegistryManifestSignature(");
    const sharedReturnAt = shared.indexOf("return {");
    for (const at of [resolveAt, blockedAt, manifestAt, shaAt, sigAt, sharedReturnAt]) {
      expect(at).toBeGreaterThan(-1);
    }
    expect(blockedAt).toBeGreaterThan(resolveAt);
    expect(manifestAt).toBeGreaterThan(blockedAt);
    expect(shaAt).toBeGreaterThan(manifestAt);
    expect(sigAt).toBeGreaterThan(shaAt);
    expect(sharedReturnAt).toBeGreaterThan(sigAt);
    // The shared chain decides nothing about the key and writes nothing to the Vault or disk.
    expect(shared).not.toMatch(/publisherKeyDecision|extractVerifiedPackage|writeFileSync|vault/);
    // The publisher-key decision (trusted, rotation, Nimbus or owner-accepted; spec R5).
    const vaultAt = fetchBody.indexOf("await publisherKeyDecision(deps, {");
    const writeAt = fetchBody.indexOf("await extractVerifiedPackage(");
    const returnAt = fetchBody.indexOf("return {");
    for (const at of [installedAt, sharedAt, vaultAt, writeAt, returnAt]) {
      expect(at).toBeGreaterThan(-1);
    }
    expect(sharedAt).toBeGreaterThan(installedAt);
    expect(vaultAt).toBeGreaterThan(sharedAt);
    expect(writeAt).toBeGreaterThan(vaultAt);
    expect(returnAt).toBeGreaterThan(writeAt);
    const stage = stripComments(
      await read("packages/gateway/src/extensions/registry/registry-package-stage.ts"),
    );
    expect(bodyOf(stage, "export async function fetchHashedPackage(")).toMatch(
      /if \(!sha256HexEqualConstantTime\(sha256Hex\(packageBytes\), vEntry\.packageSha256\)\) \{\s*throw registryHashMismatch\("package"/,
    );
    const extractBody = bodyOf(stage, "export async function extractVerifiedPackage(");
    const extractWriteAt = extractBody.indexOf("writeFileSync(archivePath, packageBytes)");
    const packagedManifestAt = extractBody.indexOf("vEntry.manifestSha256");
    const stagedEntryAt = extractBody.indexOf("vEntry.entryHash");
    for (const at of [extractWriteAt, packagedManifestAt, stagedEntryAt]) {
      expect(at).toBeGreaterThan(-1);
    }
    expect(stagedEntryAt).toBeGreaterThan(packagedManifestAt);
    // The package carries the INDEX's publisher key, the one the signature and Vault checks used.
    expect(fetchBody).toMatch(/publisherKey: entry\.publisher\.key,/);
    expect(fetchBody).toMatch(
      /publisherKeyDecision\(deps, \{\s*publisherId: entry\.publisher\.id,\s*key: entry\.publisher\.key,/,
    );
    expect(fetchBody).toMatch(/if \(!decision\.ok\) throw publisherKeyConflict\(/);
    // (3) The install half installs ONLY through installExtensionFromLocalDirectory, handed that
    // index key, a registry-scoped dependency resolver and the signed index's entry hash, and is
    // recorded against the SOURCE registry. The entry hash is checked by the plan installer (pinned
    // below) before any edge or audit row, so a mismatch undoes every package of the plan.
    const installBody = bodyOf(src, "export async function installVerifiedRegistryPackage(");
    const resolverAt = installBody.indexOf("createRegistryDependencyResolver(deps, {");
    const localAt = installBody.indexOf("await installExtensionFromLocalDirectory(");
    const sourceAt = installBody.indexOf("setExtensionSource(deps.db, installed.id,");
    for (const at of [resolverAt, localAt, sourceAt]) expect(at).toBeGreaterThan(-1);
    expect(localAt).toBeGreaterThan(resolverAt);
    expect(sourceAt).toBeGreaterThan(localAt);
    expect(installBody).toMatch(/\{ registryPlan: \{ resolver, channel \} \}/);
    // The resolver is skipped ONLY for an installed-only install (the migration, below).
    expect(installBody).toMatch(
      /options\.dependencies === "installed-only"\s*\?\s*undefined\s*:\s*createRegistryDependencyResolver\(deps, \{/,
    );
    expect(installBody).toMatch(/expectedRootEntryHash: pkg\.entryHash,/);
    expect(installBody).toMatch(/publisherKey: decodeBase64\(pkg\.publisherKey\),/);
    expect(installBody).toMatch(/sourceRegistry: reg\.name,/);
    // ...and inside it the I16 signature of the COPIED manifest is re-verified against that key
    // before the extension row is written: the install lands only after verification.
    const copySrc = await readExt("install-from-local/copy-and-verify.ts");
    const [, afterCopy = ""] = copySrc.split("async function completeExtensionInstallAfterCopy(");
    const reverifyAt = afterCopy.indexOf("await verifyAndRecordSignature(options, destManifest");
    const rowAt = afterCopy.indexOf("insertExtensionRow(options.db,");
    expect(reverifyAt).toBeGreaterThan(-1);
    expect(rowAt).toBeGreaterThan(reverifyAt);
    const local = await readExt("install-from-local/plan-install.ts");
    // The plan installer: every installed registry package's entry hash (each dependency against
    // its index entry, the root against expectedRootEntryHash) is checked before the edges and the
    // audit row are recorded, and any failure rolls back every package the plan created.
    const planBody = local.slice(local.indexOf("async function installApprovedPlan("));
    const rootCheckAt = planBody.indexOf(
      "assertInstalledEntryHash(root, options.expectedRootEntryHash)",
    );
    const depInstallAt = planBody.indexOf("await installStagedDependency(");
    const recordAt = planBody.indexOf("recordPlanInstallAndAudit(");
    const rollbackAt = planBody.indexOf("rollbackCreatedPackages(options.db, created)");
    for (const at of [rootCheckAt, depInstallAt, recordAt, rollbackAt]) {
      expect(at).toBeGreaterThan(-1);
    }
    expect(recordAt).toBeGreaterThan(Math.max(rootCheckAt, depInstallAt));
    expect(rollbackAt).toBeGreaterThan(recordAt);
    const depFn = local.slice(local.indexOf("async function installStagedDependency("));
    expect(depFn.slice(0, depFn.indexOf("\n}\n"))).toMatch(
      /assertInstalledEntryHash\(installed, dep\.vEntry\.entryHash\);[\s\S]*setExtensionSource\(/,
    );
    // (4) Only two production files may name the install half (a call, an import or an alias): the
    // composition above, and the migration engine, which rebuilds the package from a stage whose
    // tree digest equals the one fetchVerifiedRegistryPackage verified, and requires the installed
    // digest to equal it too.
    const callers = (await readDirFiles("packages/gateway/src"))
      .filter((f) => /\binstallVerifiedRegistryPackage\b/.test(stripComments(f.contents)))
      .map((f) => f.rel)
      .sort();
    expect(callers).toEqual([
      "extensions/migration/migration-engine.ts",
      "extensions/registry/install-from-registry.ts",
    ]);
    // A migration installs exactly ONE package (spec § 8.1): its `extension.migrate` consent names
    // only the root, so its install builds no dependency resolver and fetches no dependency — every
    // call of the install half in the engine passes the installed-only option.
    // The engine's helpers live in modules beside it, so the calls are counted over the whole folder.
    const migrationFiles = await readDirFiles("packages/gateway/src/extensions/migration");
    expect(migrationFiles.length).toBeGreaterThan(1);
    expect(migrationFiles.map((f) => f.rel)).toContain("migration-engine.ts");
    const migrationSrc = migrationFiles.map((f) => stripComments(f.contents)).join("\n");
    const migrationCalls = [
      ...migrationSrc.matchAll(
        /await install\(installDeps\([^)]*\), pkg, "stable"(, \{[^}]*\})?\)/g,
      ),
    ];
    expect(migrationCalls).toHaveLength(1);
    expect(migrationCalls[0]?.[1]).toMatch(/dependencies: "installed-only"/);
    expect(migrationSrc).toMatch(
      /const install = deps\.installVerified \?\? installVerifiedRegistryPackage;/,
    );
    expect(migrationSrc.match(/\bawait install\(/g)).toHaveLength(1);
    // Resolution reads only freshly VERIFIED indexes, and refuses ambiguity.
    const resolver = stripComments(
      await read("packages/gateway/src/extensions/registry/registry-resolve.ts"),
    );
    expect(resolver).toMatch(/targets\.map\(\(reg\) => fetchVerifiedIndex\(deps, reg\)\)/);
    expect(resolver).toMatch(
      /if \(carrying\.length > 1\) \{\s*throw new RegistryError\(\s*"ERR_REGISTRY_AMBIGUOUS"/,
    );
    // …and refuses a bare id while any configured registry failed this call (no reachability priority).
    expect(resolver).toMatch(
      /if \(registryName === undefined\) \{\s*throw new RegistryError\(\s*"ERR_REGISTRY_AMBIGUOUS"/,
    );
    expect(resolver.indexOf("if (read.failures.length > 0) {")).toBeGreaterThan(-1);
    expect(resolver.indexOf("if (read.failures.length > 0) {")).toBeLessThan(
      resolver.indexOf("const found = carrying[0];"),
    );
    // Verified = the pinned root key, then the non-decreasing sequence.
    const fetchSrc = stripComments(
      await read("packages/gateway/src/extensions/registry/registry-fetch.ts"),
    );
    const verifiedAt = fetchSrc.indexOf("export async function fetchVerifiedIndex(");
    expect(verifiedAt).toBeGreaterThan(-1);
    const verified = fetchSrc.slice(
      verifiedAt,
      fetchSrc.indexOf("export async function", verifiedAt + 1),
    );
    const pinnedAt = verified.indexOf("await verifyRegistryIndexPinned(index, reg.rootKey);");
    const seqAt = verified.indexOf("if (index.sequence < reg.lastSequence)");
    expect(pinnedAt).toBeGreaterThan(-1);
    expect(seqAt).toBeGreaterThan(pinnedAt);
    // The source columns are written by ONE production function, called from the registry installer
    // (the root) and from the plan installer for a dependency it staged from a verified registry
    // resolution (a `StagedDependency`, which only `RegistryDependencyResolver.stage` produces).
    const files = await readDirFiles("packages/gateway/src");
    const sourceWriters = files
      .filter((f) => /UPDATE\s+extension\s+SET[^;]*\bsource_/.test(stripComments(f.contents)))
      .map((f) => f.rel);
    expect(sourceWriters).toEqual(["extensions/registry/registry-store.ts"]);
    const setSourceCallers = files
      .filter((f) => f.rel !== "extensions/registry/registry-store.ts")
      .filter((f) => /\bsetExtensionSource\b/.test(stripComments(f.contents)))
      .map((f) => f.rel)
      .sort();
    expect(setSourceCallers).toEqual([
      "extensions/install-from-local/plan-install.ts",
      "extensions/registry/install-from-registry.ts",
    ]);
    const localSrc = await readExt("install-from-local/plan-install.ts");
    expect(localSrc.match(/\bsetExtensionSource\(/g)).toHaveLength(1);
    const stagedDepFn = localSrc.slice(localSrc.indexOf("async function installStagedDependency("));
    expect(stagedDepFn.slice(0, stagedDepFn.indexOf("\n}\n"))).toMatch(
      /dep: StagedDependency,[\s\S]*setExtensionSource\(options\.db, dep\.id, \{\s*registry: dep\.reg\.name,/,
    );
    // `StagedDependency` is a structural type and `registryPlan` an option, so what makes the
    // dependency source write above verified-chain-only is WHO can hand the plan installer a
    // resolver: only the registry installer names `registryPlan` (besides the install-from-local
    // modules below, which declare and read it) or the resolver factory (besides its defining module).
    const production = files.filter((f) => !f.rel.endsWith(".test.ts"));
    const localModules =
      /^extensions\/install-from-local(\/(approval-request|plan-install|promotion|solver-inputs|types))?\.ts$/;
    const namingPlan = production
      .filter((f) => !localModules.test(f.rel))
      .filter((f) => /\bregistryPlan\b/.test(stripComments(f.contents)))
      .map((f) => f.rel);
    expect(namingPlan).toEqual(["extensions/registry/install-from-registry.ts"]);
    const namingFactory = production
      .filter((f) => f.rel !== "extensions/registry/registry-dependency-fetcher.ts")
      .filter((f) => /\bcreateRegistryDependencyResolver\b/.test(stripComments(f.contents)))
      .map((f) => f.rel);
    expect(namingFactory).toEqual(["extensions/registry/install-from-registry.ts"]);
  });

  test("source pin: an update is detected from the source registry only, and apply re-verifies before the swap", async () => {
    const detect = stripComments(
      await read("packages/gateway/src/extensions/registry/registry-update-source.ts"),
    );
    expect(detect).toContain(
      "const reg = resolveRegistry(deps.db, name, builtinRegistryOf(deps.fetch));",
    );
    expect(detect).toContain("r.source.rootFingerprint === reg.rootFingerprint");
    const orch = stripComments(
      await read("packages/gateway/src/extensions/auto-update-orchestrate.ts"),
    );
    const upAt = orch.indexOf("export function createPerformUpgrade(");
    expect(upAt).toBeGreaterThan(-1);
    const up = orch.slice(upAt, orch.indexOf("export interface PerformDowngradeDeps"));
    const reverifyAt = up.indexOf("await deps.reverifyManifest(update, deps.signal);");
    const fetchAt = up.indexOf("await deps.fetchPackage(update, deps.signal);");
    const shaAt = up.indexOf('throw new Error("sha256_mismatch");');
    const swapAt = up.indexOf("await applyUpgradeSwap(");
    for (const at of [reverifyAt, fetchAt, shaAt, swapAt]) expect(at).toBeGreaterThan(-1);
    expect(fetchAt).toBeGreaterThan(reverifyAt);
    expect(swapAt).toBeGreaterThan(Math.max(reverifyAt, shaAt));
    // The production runtime wires the REAL re-verification and fetches from the source only.
    const init = stripComments(await read("packages/gateway/src/extensions/auto-update-init.ts"));
    expect(init).toMatch(
      /reverifyManifest: async \(update, signal\) => \{\s*await opts\.freshenTrust\?\.\(\);\s*verifiedKeys\.set\(\s*updateKey\(update\),\s*await reverifyUpdateManifest\(fetchDeps, opts\.vault, update, signal\),\s*\);\s*\},/,
    );
    expect(init).toMatch(
      /fetchRegistryBytes\(\s*fetchDeps,\s*sourceRegistryOf\(fetchDeps, update\),/,
    );
    const rvAt = init.indexOf("async function reverifyUpdateManifest(");
    expect(rvAt).toBeGreaterThan(-1);
    const rv = init.slice(rvAt, init.indexOf("export function createAutoUpdateRuntime("));
    const order = [
      "const reg = sourceRegistryOf(fetchDeps, update);",
      "await fetchVerifiedIndex(fetchDeps, reg, signal);",
      "await fetchRegistryManifest(",
      "await publisherKeyDecision(",
      "await verifyRegistryManifestSignature(",
    ].map((needle) => rv.indexOf(needle));
    for (const at of order) expect(at).toBeGreaterThan(-1);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The upgrade is built in exactly one production place: that runtime.
    const callers = (await readDirFiles("packages/gateway/src"))
      .filter((f) => /(?<!function )\bcreatePerformUpgrade\(/.test(stripComments(f.contents)))
      .map((f) => f.rel);
    expect(callers).toEqual(["extensions/auto-update-init.ts"]);
  });
});
