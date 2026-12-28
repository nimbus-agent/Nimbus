/**
 * Install an extension from a registry (spec § 8.6). Registry bytes become installed code here, so
 * the order is the point: every hash and the publisher signature are checked BEFORE anything is
 * extracted, the Vault is consulted BEFORE the owner is asked, and the owner is asked (inside
 * `installExtensionFromLocalDirectory`) BEFORE a byte lands in the install tree.
 */

import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isStarterPack,
  provenanceMatching,
  publisherKeyFingerprint,
  type RegistryChannel,
  RegistryError,
  readManifestRepository,
} from "@nimbus-dev/registry-format";
import { type ExtensionRow, listExtensions } from "../../automation/extension-store.ts";
import type {
  AddedPackage,
  AvailableUpdate,
  UpdatePlan,
  UpdatePlanContext,
} from "../auto-update-types.ts";
import {
  conflictErrorsOf,
  DependencyConflictError,
  DependencyConflictsError,
  describeDependencyConflict,
} from "../dependency-errors.ts";
import { assertRootConstraintsSatisfied, resolveClosure } from "../dependency-graph.ts";
import {
  type ExtensionManifestForSolver,
  type InstallPlan,
  registryNameOf,
} from "../dependency-types.ts";
import {
  buildSolverInputs,
  type InstallExtensionFromLocalResult,
  type InstalledPlanDependencies,
  installExtensionFromLocalDirectory,
  installedDependencyRow,
  installPlanDependencies,
  isPromotedInstall,
  type PromotedInstallResult,
  promoteInstalledDependency,
} from "../install-from-local.ts";
import { publisherKeyConflict, publisherKeyDecision } from "../trust/publisher-key-decision.ts";
import { assertNotBlocked, type BlockSubject, blocksFor } from "../trust/trust-blocks.ts";
import { decodeBase64 } from "../verify-signature.ts";
import { sourceRegistryOf } from "./builtin-registry.ts";
import {
  keepInstalledProvenance,
  withEvidence,
  withKeyChange,
  withLivenessEvidence,
  withProvenance,
  withProvenanceRecheck,
} from "./install-evidence.ts";
import { dependencyFailurePhase, phasedError, registryInstallFailure } from "./install-failures.ts";
import type {
  InstallFromRegistryDeps,
  InstallFromRegistryRequest,
  InstallVerifiedRegistryPackageOptions,
  RegistryInstallResult,
  VerifiedPackageBytes,
  VerifiedPackageBytesRequest,
  VerifiedRegistryPackage,
} from "./install-types.ts";
import { createRegistryDependencyResolver } from "./registry-dependency-fetcher.ts";
import type { RegistryFetchDeps } from "./registry-fetch.ts";
import { fetchRegistryManifest, verifyRegistryManifestSignature } from "./registry-manifest.ts";
import {
  assertEmptyStagingDir,
  extractVerifiedPackage,
  fetchHashedPackage,
} from "./registry-package-stage.ts";
import { resolveRegistryEntry } from "./registry-resolve.ts";
import { getExtensionSource, setExtensionSource } from "./registry-store.ts";
import { selectVersion } from "./registry-version-select.ts";
import { assertPlanIsApproved, recheckApprovedPackages } from "./update-recheck.ts";
import { versionEvidence } from "./version-evidence.ts";

export type {
  InstallFromRegistryDeps,
  InstallFromRegistryRequest,
  InstallVerifiedRegistryPackageOptions,
  RegistryInstallResult,
  VerifiedPackageBytes,
  VerifiedPackageBytesRequest,
  VerifiedRegistryPackage,
} from "./install-types.ts";
export { MAX_REGISTRY_MANIFEST_BYTES } from "./registry-manifest.ts";

/**
 * The verified chain an install and an author's clone share (I44), in this order: resolve the entry
 * through verified indexes, pick the version (I48: never a blocked one by default), refuse a blocked
 * version, fetch the hash-checked manifest, fetch the hash-checked package, verify the manifest's
 * I16 signature with the INDEX's publisher key. It makes no publisher-key decision, writes nothing to
 * the Vault and nothing to disk; its only writes are the fetch's own (the registry anti-rollback
 * sequence advances, and remote requests append registry egress rows).
 */
export async function fetchVerifiedPackageBytes(
  fetchDeps: RegistryFetchDeps,
  db: Database,
  req: VerifiedPackageBytesRequest,
): Promise<VerifiedPackageBytes> {
  const { reg, index, entry } = await resolveRegistryEntry(fetchDeps, req.id, req.registry);
  const rootFingerprint = publisherKeyFingerprint(reg.rootKey);
  // I48: refused BEFORE any manifest or package request, and before the owner is asked anything.
  const subjectAt = (version: string): BlockSubject => ({
    extensionId: req.id,
    version,
    publisherId: entry.publisher.id,
    keyFingerprint: publisherKeyFingerprint(entry.publisher.key),
    source: { registry: reg.name, rootFingerprint },
  });
  const [version, vEntry] = selectVersion(
    req.id,
    entry.versions,
    req,
    (v) => blocksFor(db, subjectAt(v)).length > 0,
  );
  assertNotBlocked(db, subjectAt(version));

  const fetched = await fetchRegistryManifest(fetchDeps, reg, entry, req.id, version, vEntry);
  // Hashes first: nothing is verified or extracted from bytes the index did not sign.
  const packageBytes = await fetchHashedPackage(fetchDeps, reg, req.id, version, vEntry);
  await verifyRegistryManifestSignature(fetched, req.id, version);
  return { reg, index, entry, version, vEntry, fetched, packageBytes, rootFingerprint };
}

/**
 * Spec § 8.6 steps 1-5 for an install: resolve the entry, fetch the signed index's manifest and
 * package, check every hash and the I16 publisher signature, check the Vault's cached publisher key,
 * and extract the package into `intoDir`. Nothing is installed: no `extension` row, no publisher key
 * written to the Vault, no install audit row, no approval prompt.
 *
 * It is NOT write-free. Resolving the entry fetches the signed index, which advances the registry's
 * anti-rollback sequence (`registry` row) and appends the registry egress ledger rows for every
 * index, manifest and package request. Those belong to fetching and stay here. The only other
 * write is the staged tree under `intoDir`.
 *
 * `intoDir` is the caller's: it must be absent or an empty directory (otherwise this throws
 * `ERR_REGISTRY_EXTRACT_FAILED` before fetching anything). The archive and the extracted tree are
 * written inside it; on any failure they are removed again. On success the caller owns the staged
 * tree and removes it.
 */
export async function fetchVerifiedRegistryPackage(
  deps: InstallFromRegistryDeps,
  req: InstallFromRegistryRequest,
  intoDir: string,
): Promise<VerifiedRegistryPackage> {
  // An installed id is refused before anything is fetched, whichever registry carries it.
  if (listExtensions(deps.db).some((r) => r.id === req.id)) {
    throw new RegistryError(
      "ERR_REGISTRY_ALREADY_INSTALLED",
      `${req.id} is already installed; use \`nimbus extension update ${req.id}\`, or remove it first`,
    );
  }
  assertEmptyStagingDir(intoDir);
  const fetchDeps: RegistryFetchDeps = { ...deps.fetch, db: deps.db };
  const { reg, index, entry, version, vEntry, fetched, packageBytes, rootFingerprint } =
    await fetchVerifiedPackageBytes(fetchDeps, deps.db, req);
  const { manifest } = fetched;

  // A key the Vault does not trust yet is accepted only along the publisher's rotation chain, when
  // Nimbus vouches for it, or when the owner named its exact fingerprint (spec R5).
  const decision = await publisherKeyDecision(deps, {
    publisherId: entry.publisher.id,
    key: entry.publisher.key,
    source: { registry: reg.name, rootFingerprint },
    ...(req.acceptPublisherKey === undefined ? {} : { acceptFingerprint: req.acceptPublisherKey }),
  });
  if (!decision.ok) throw publisherKeyConflict(entry.publisher.id, decision);

  const { sourceRoot } = await extractVerifiedPackage(
    packageBytes,
    req.id,
    version,
    vEntry,
    manifest,
    intoDir,
  );
  return {
    id: req.id,
    version,
    sourceRoot,
    manifest,
    publisherKey: entry.publisher.key,
    entryHash: vEntry.entryHash,
    reg,
    rootFingerprint,
    publisherChange:
      decision.change === null ? null : { change: decision.change, via: decision.via },
    provenance:
      provenanceMatching(vEntry, readManifestRepository(JSON.parse(fetched.text) as unknown)) ??
      null,
    evidence: versionEvidence({
      registry: reg.name,
      versions: entry.versions,
      version,
      declaresNetwork: manifest.permissions.network.length > 0,
      starterPack: isStarterPack(manifest),
      now: deps.fetch.now(),
    }),
    index,
  };
}

/** The optional plan-installer inputs the deps carry, each present only when set. */
function optionalPlanDeps(
  deps: InstallFromRegistryDeps,
): Pick<InstallFromRegistryDeps, "planStagingRoot" | "continuityTable" | "requirementStatuses"> {
  return {
    ...(deps.planStagingRoot === undefined ? {} : { planStagingRoot: deps.planStagingRoot }),
    ...(deps.continuityTable === undefined ? {} : { continuityTable: deps.continuityTable }),
    ...(deps.requirementStatuses === undefined
      ? {}
      : { requirementStatuses: deps.requirementStatuses }),
  };
}

/**
 * Installs a package `fetchVerifiedRegistryPackage` already verified, with every dependency it is
 * missing: the Vault is already checked; the solve reads each dependency's manifest only through a
 * registry-scoped resolver (I44: verified index, manifest hash, I16 signature, Vault, I48); the owner
 * is asked ONCE (inside `installExtensionFromLocalDirectory`), over every package, before a byte
 * lands in the install tree; and the plan installer then stages, installs and entry-hash-checks
 * every package — this one included, against `pkg.entryHash` — all or nothing. `channel` is the one
 * the owner ASKED for (spec § 8.1), not the resolved version's: a `--channel beta` install that
 * resolved to a stable version keeps tracking beta, and its dependencies are chosen on it too.
 * The staged tree under `pkg.sourceRoot` is left for the caller to remove.
 */
export async function installVerifiedRegistryPackage(
  deps: InstallFromRegistryDeps,
  pkg: VerifiedRegistryPackage,
  channel: RegistryChannel,
  options: InstallVerifiedRegistryPackageOptions = {},
): Promise<RegistryInstallResult> {
  const { id, version, reg, rootFingerprint } = pkg;
  const publisher = pkg.manifest.publisher;
  if (publisher === undefined) {
    throw new RegistryError(
      "ERR_REGISTRY_MANIFEST_MISMATCH",
      `the verified manifest of ${id}@${version} names no publisher`,
    );
  }
  // One resolver per install: it is single-solve (a refused index read is remembered). None at all
  // for an installed-only install: its dependencies resolve against installed copies only.
  const resolver =
    options.dependencies === "installed-only"
      ? undefined
      : createRegistryDependencyResolver(deps, {
          reg,
          channel,
          ...(pkg.index === undefined ? {} : { index: pkg.index }),
        });
  let installed: InstallExtensionFromLocalResult | PromotedInstallResult;
  try {
    installed = await installExtensionFromLocalDirectory({
      db: deps.db,
      extensionsDir: deps.extensionsDir,
      sourcePath: pkg.sourceRoot,
      displaySourcePath: `registry ${reg.name}: ${id}@${version}`,
      vault: deps.vault,
      publisherKey: decodeBase64(pkg.publisherKey),
      sourceRegistry: reg.name,
      rootFingerprint,
      approve: withEvidence(
        withProvenance(
          withKeyChange(deps.approve, pkg.publisherChange),
          pkg.provenance,
          pkg.reg.name,
          pkg.provenanceRecheck,
        ),
        pkg.evidence,
      ),
      ...(resolver === undefined ? {} : { registryPlan: { resolver, channel } }),
      ...optionalPlanDeps(deps),
      // Checked by the plan installer before anything is recorded: a mismatch undoes every package.
      expectedRootEntryHash: pkg.entryHash,
    });
  } catch (e) {
    throw registryInstallFailure(e);
  }
  // Unreachable: a registry-driven local install never promotes (the fetch refused an installed id).
  if (isPromotedInstall(installed)) {
    throw new RegistryError("ERR_REGISTRY_ALREADY_INSTALLED", `${id} is already installed`);
  }
  setExtensionSource(deps.db, installed.id, { registry: reg.name, rootFingerprint, channel });
  try {
    keepInstalledProvenance(deps, pkg);
  } catch {
    // Evidence only (I51): a failure to record it never fails an install that has committed.
  }
  return {
    ...installed,
    sourceRegistry: reg.name,
    rootFingerprint,
    publisher: { id: publisher.id, fingerprint: publisherKeyFingerprint(pkg.publisherKey) },
    dependencies: installed.installed.flatMap((n) =>
      n.newlyInstalled && n.id !== id && n.source !== null
        ? [{ id: n.id, version: n.version, registry: registryNameOf(n.source) }]
        : [],
    ),
  };
}

/**
 * The installed dependency an explicit registry install keeps instead of refusing (spec § 8.1), or
 * `undefined`. Only a dependency with a recorded registry source is promotable. A request that
 * names another version, or another registry or channel than the one the dependency came from, is
 * not a request for the installed copy: it is refused as before.
 */
function promotableRegistryDependency(
  db: Database,
  req: InstallFromRegistryRequest,
): ExtensionRow | undefined {
  const row = installedDependencyRow(db, req.id);
  if (row === undefined) return undefined;
  if (req.version !== undefined && req.version !== row.version) return undefined;
  const source = getExtensionSource(db, req.id);
  // A dependency with no recorded registry source came in some other way (a local folder): a
  // registry install never vouches for it.
  if (source === undefined) return undefined;
  if (req.registry !== undefined && req.registry !== source.registry) return undefined;
  if (req.channel !== undefined && req.channel !== source.channel) return undefined;
  return row;
}

export async function installFromRegistry(
  deps: InstallFromRegistryDeps,
  req: InstallFromRegistryRequest,
): Promise<RegistryInstallResult | PromotedInstallResult> {
  // Before any fetch: a promotion makes no network request and appends no egress row.
  const promotable = promotableRegistryDependency(deps.db, req);
  if (promotable !== undefined) return promoteInstalledDependency(deps.db, promotable);
  const tmp = mkdtempSync(join(deps.tempRoot ?? tmpdir(), "nimbus-reg-"));
  try {
    const pkg = await fetchVerifiedRegistryPackage(deps, req, tmp);
    const shown = await withProvenanceRecheck(deps, await withLivenessEvidence(deps, pkg));
    return await installVerifiedRegistryPackage(deps, shown, req.channel ?? "stable");
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* best-effort: the extension is already committed (or the install refused) */
    }
  }
}

/**
 * Solves an update's dependency closure through the same registry-scoped resolver a registry install
 * uses (I44): the update's own recorded source registry, still pinned to the root key it was
 * detected under, and each dependency from the registry its declaration resolves to among those the
 * owner added — through the verified chain (pinned root key, index hashes, I16 signature, Vault
 * publisher keys, I48 blocks). Nothing is installed or staged: the returned resolver holds the
 * verified manifests, and the apply stages exactly the plan's added packages from it.
 *
 * The installed OLD version stays in the solver's `installed` map, so the root node is newly
 * installed at `toVersion`, while its own old edges are dropped from the active constraints so they
 * do not constrain the new version. Installed dependents' ranges on the root are checked first
 * (`resolveClosure` does not check constraints on the root itself).
 *
 * Throws `DependencyConflictError` (a range nothing satisfies, a cycle), `RegistryError` (a
 * dependency naming a registry the owner has not added, a source mismatch, a refused manifest),
 * `OfflineDependencyResolutionError` (a registry could not be reached), or
 * `source_registry_changed: …` when the source registry was removed or re-pinned.
 */
export async function planUpdate(
  deps: InstallFromRegistryDeps,
  update: Pick<
    AvailableUpdate,
    "id" | "toVersion" | "channel" | "sourceRegistry" | "rootFingerprint"
  >,
  newManifest: ExtensionManifestForSolver,
  context: UpdatePlanContext = {},
): Promise<UpdatePlan> {
  if (newManifest.id !== update.id || newManifest.version !== update.toVersion) {
    throw new Error(
      `the manifest to plan is ${newManifest.id}@${newManifest.version}, not the update's ${update.id}@${update.toVersion}`,
    );
  }
  const reg = sourceRegistryOf({ ...deps.fetch, db: deps.db }, update);
  const { installed, activeConstraints } = buildSolverInputs(deps.db);
  const constraints = new Map(activeConstraints);
  constraints.delete(update.id);
  // Every conflict is reported (one line each): one on the root itself does not stop the solve.
  let rootConflict: DependencyConflictError | undefined;
  try {
    assertRootConstraintsSatisfied(update.id, update.toVersion, constraints);
  } catch (e) {
    if (!(e instanceof DependencyConflictError)) throw e;
    rootConflict = e;
  }
  // The channel the install TRACKS (spec § 8.1), as a registry install chooses its dependencies on.
  const channel = getExtensionSource(deps.db, update.id)?.channel ?? update.channel;
  const resolver = createRegistryDependencyResolver(deps, {
    reg,
    channel,
    // The detector's verified read of the source index, only for the registry it came from.
    ...(context.index === undefined ? {} : { index: context.index }),
    ...(context.signal === undefined ? {} : { signal: context.signal }),
    // One detection poll's index reads, shared by all of its plans (never across polls).
    ...(context.indexes === undefined ? {} : { indexes: context.indexes }),
  });
  let plan: InstallPlan;
  try {
    plan = await resolveClosure(newManifest, resolver.rootSource, resolver.fetcher, {
      installed,
      activeConstraints: constraints,
      collectConflicts: true,
    });
  } catch (e) {
    throw rootConflict === undefined
      ? e
      : new DependencyConflictsError([rootConflict, ...conflictErrorsOf(e)]);
  }
  if (rootConflict !== undefined) throw rootConflict;
  const addedPackages: AddedPackage[] = plan.nodes.flatMap((n) =>
    n.newlyInstalled && n.id !== update.id && n.source !== null
      ? [
          {
            id: n.id,
            version: n.version,
            registry: registryNameOf(n.source),
            registryUrl: resolver.registryUrl(n.source),
          },
        ]
      : [],
  );
  return { resolver, plan, addedPackages };
}

/**
 * The apply half of an update's plan (I44): installs exactly the packages the owner approved in
 * the `extension.autoUpdate` prompt, each from the registry its declaration resolved to, through
 * the resolver that verified it at the gate — re-checked first (`recheckApprovedPackages`), then
 * staged and installed all or nothing by the plan installer. The update's root is not installed
 * here: the caller swaps it in, records every edge with its row, and calls `rollback` on failure.
 * Every error message starts with its audit phase.
 */
export async function installUpdateDependencies(
  deps: InstallFromRegistryDeps,
  update: Pick<AvailableUpdate, "id" | "toVersion" | "channel">,
  approved: UpdatePlan,
  signal?: AbortSignal,
): Promise<InstalledPlanDependencies> {
  assertPlanIsApproved(update.id, approved);
  // Another extension may have come to constrain the root since the gate.
  const { activeConstraints } = buildSolverInputs(deps.db);
  const constraints = new Map(activeConstraints);
  constraints.delete(update.id);
  try {
    assertRootConstraintsSatisfied(update.id, update.toVersion, constraints);
  } catch (e) {
    throw e instanceof DependencyConflictError
      ? new Error(`update_conflicts: ${describeDependencyConflict(e.conflict)}`, { cause: e })
      : e;
  }
  await recheckApprovedPackages(deps, approved, signal);
  // The channel the install TRACKS, as `planUpdate` resolved the dependencies on.
  const channel = getExtensionSource(deps.db, update.id)?.channel ?? update.channel;
  try {
    return await installPlanDependencies(
      {
        db: deps.db,
        extensionsDir: deps.extensionsDir,
        vault: deps.vault,
        registryPlan: { resolver: approved.resolver, channel },
        ...(deps.planStagingRoot === undefined ? {} : { planStagingRoot: deps.planStagingRoot }),
      },
      approved.plan,
      update.id,
    );
  } catch (e) {
    throw phasedError(dependencyFailurePhase(e), e);
  }
}
