import { existsSync } from "node:fs";
import { publisherKeyFingerprint, RegistryError } from "@nimbus-dev/registry-format";
import { listExtensions } from "../automation/extension-store.ts";
import { appendAuditEntry } from "../db/audit-chain.ts";
import { sha256HexEqualConstantTime } from "../util/timing-safe-compare.ts";
import type { NimbusVault } from "../vault/index.ts";
import { ExtensionAutoUpdater } from "./auto-update.ts";
import { MAX_TARBALL_BYTES } from "./auto-update-apply.ts";
import {
  currentQualityChange,
  runGrantNarrowedFor,
  updateRequirementStatuses,
} from "./auto-update-approval-reads.ts";
import { AutoUpdateCache } from "./auto-update-cache.ts";
import {
  assertPlanMatchesManifest,
  orphanedAfterEdgeRewrite,
} from "./auto-update-dependency-edges.ts";
import {
  createPerformDowngrade,
  createPerformUpgrade,
  type PerformUpgradeDeps,
  type UpgradeDependencies,
} from "./auto-update-orchestrate.ts";
import {
  extensionRowVersionWriter,
  recordDeclaredFingerprint,
  recordVerifyingKey,
  type VerifiedUpdateKey,
} from "./auto-update-row-writes.ts";
import type {
  AutoUpdateInitOpts,
  AutoUpdateRuntime,
  AutoUpdateRuntimeBag,
} from "./auto-update-runtime-types.ts";
import type {
  AvailableUpdate,
  DowngradeOutcome,
  UpdatePlan,
  UpgradeOutcome,
} from "./auto-update-types.ts";
import { forwardDeps } from "./dependency-store.ts";
import { listInstalledRows } from "./installed-manifest-rows.ts";
import { installedManifestDependsOn } from "./manifest.ts";
import { namedDependencyEdges } from "./named-dependency-edges.ts";
import { extractPackage } from "./package-extract.ts";
import { currentSourceRegistry, sourceRegistryOf } from "./registry/builtin-registry.ts";
import {
  type InstallFromRegistryDeps,
  installUpdateDependencies,
  planUpdate,
} from "./registry/install-from-registry.ts";
import {
  FETCH_FAILURE_CODES,
  fetchRegistryBytes,
  fetchVerifiedIndex,
  type RegistryFetchDeps,
} from "./registry/registry-fetch.ts";
import {
  fetchRegistryManifest,
  verifyRegistryManifestSignature,
  verifySignedManifest,
} from "./registry/registry-manifest.ts";
import { collectRegistryUpdates } from "./registry/registry-update-source.ts";
import { getRunGrant } from "./run-grant-store.ts";
import { publisherKeyConflict, publisherKeyDecision } from "./trust/publisher-key-decision.ts";
import { assertNotBlocked, TrustBlockError } from "./trust/trust-blocks.ts";
import { verifiedPublisherFor } from "./trust/verified-publisher.ts";
import { prevVersionDir } from "./version-store.ts";

/**
 * `perform`, then `onApplied(update.id)` — only when `perform` resolved. A throwing hook is
 * swallowed: the update is committed by then, and reporting it as failed would be false.
 */
export function withUpdateAppliedHook<Rest extends unknown[], Result = void>(
  perform: (update: AvailableUpdate, ...rest: Rest) => Promise<Result>,
  onApplied: ((extensionId: string) => void) | undefined,
): (update: AvailableUpdate, ...rest: Rest) => Promise<Result> {
  if (onApplied === undefined) return perform;
  return async (update, ...rest) => {
    const result = await perform(update, ...rest);
    try {
      onApplied(update.id);
    } catch {
      // The update stands; the stale grant still refuses every spawn (I43) until re-approval.
    }
    return result;
  };
}

async function sha256OfBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function updateFailurePhase(e: unknown): "trust_blocked" | "download_failed" | "signature_failed" {
  if (e instanceof TrustBlockError) return "trust_blocked";
  return e instanceof RegistryError && FETCH_FAILURE_CODES.has(e.code)
    ? "download_failed"
    : "signature_failed";
}

/**
 * Apply-time re-verification (spec § 8.8, § 8.6 steps 2–4): the CURRENT signed index must still list
 * exactly this manifest and package for `id@toVersion`, the manifest must match its signed hash and
 * the index's publisher, the Vault must not trust a different key for that publisher, and the I16
 * signature must verify with the index's key. A failure to REACH the registry throws
 * `download_failed: …`; every other failure throws `signature_failed: …` (the audit phase).
 */
async function reverifyUpdateManifest(
  fetchDeps: RegistryFetchDeps,
  vault: NimbusVault,
  update: AvailableUpdate,
  signal: AbortSignal,
): Promise<VerifiedUpdateKey> {
  // The publisher the INSTALLED copy declares: an index that now lists another publisher for this
  // id is a different trust root, whatever the Vault holds for the new one.
  const installedRow = listInstalledRows(fetchDeps.db).find((r) => r.id === update.id);
  const installedPublisher = installedRow?.manifest.publisher?.id;
  const reg = sourceRegistryOf(fetchDeps, update);
  try {
    const index = await fetchVerifiedIndex(fetchDeps, reg, signal);
    const entry = index.extensions[update.id];
    const vEntry = entry?.versions[update.toVersion];
    if (
      entry === undefined ||
      vEntry === undefined ||
      !sha256HexEqualConstantTime(vEntry.manifestSha256, update.manifestHash) ||
      !sha256HexEqualConstantTime(vEntry.packageSha256, update.packageSha256) ||
      vEntry.package !== update.packagePath ||
      !sha256HexEqualConstantTime(vEntry.entryHash, update.entryHash)
    ) {
      throw new Error(`the index no longer lists this ${update.id}@${update.toVersion}`);
    }
    const fetched = await fetchRegistryManifest(
      fetchDeps,
      reg,
      entry,
      update.id,
      update.toVersion,
      vEntry,
      signal,
    );
    if (entry.publisher.id !== installedPublisher) {
      throw new RegistryError(
        "ERR_REGISTRY_PUBLISHER_KEY_CONFLICT",
        `the index names publisher "${entry.publisher.id}", not the installed one, for ${update.id}`,
      );
    }
    const decision = await publisherKeyDecision(
      { db: fetchDeps.db, vault },
      {
        publisherId: entry.publisher.id,
        key: entry.publisher.key,
        source: { registry: reg.name, rootFingerprint: reg.rootFingerprint },
        installedFingerprint: installedRow?.keyFingerprint ?? null,
        ...(update.acceptedPublisherKey === undefined
          ? {}
          : { acceptFingerprint: update.acceptedPublisherKey }),
      },
    );
    if (!decision.ok) throw publisherKeyConflict(entry.publisher.id, decision);
    await verifyRegistryManifestSignature(fetched, update.id, update.toVersion);
    // I48: a block that landed after detection (or since the last apply attempt) refuses here,
    // before anything is downloaded or swapped.
    assertNotBlocked(fetchDeps.db, {
      extensionId: update.id,
      version: update.toVersion,
      publisherId: entry.publisher.id,
      keyFingerprint: publisherKeyFingerprint(entry.publisher.key),
      source: { registry: reg.name, rootFingerprint: reg.rootFingerprint },
    });
    return {
      publisherId: entry.publisher.id,
      key: fetched.publisherKey,
      dependsOn: fetched.manifest.dependsOn,
    };
  } catch (e) {
    throw new Error(`${updateFailurePhase(e)}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const updateKey = (u: AvailableUpdate): string => `${u.id}@${u.toVersion}`;

export function createAutoUpdateRuntime(opts: AutoUpdateInitOpts): AutoUpdateRuntime {
  const cache = new AutoUpdateCache();
  const abortController = new AbortController();
  const fetchDeps: RegistryFetchDeps = { ...opts.fetch, db: opts.db };

  // The SQLite reads/writes below are synchronous, but the daemon and the IPC bag take
  // Promise-returning callbacks. A body that can throw is lifted with `Promise.try`, which keeps
  // that throw a REJECTION (what the former `async` wrappers produced); one that cannot throw
  // just returns `Promise.resolve`.
  const wrapAudit = (type: string, payload: Record<string, unknown>): Promise<void> => {
    try {
      appendAuditEntry(opts.db, {
        actionType: type,
        hitlStatus: "not_required",
        actionJson: JSON.stringify(payload),
        timestamp: Date.now(),
      });
    } catch {
      // Best-effort — the BLAKE3 chain may be locked or full; do not fault
      // the daemon over an audit-write failure.
    }
    return Promise.resolve();
  };

  const dbUpdateExtensionRow = extensionRowVersionWriter(opts.db);

  // The plan's registry deps (detection and the approval). Planning installs nothing and asks
  // nobody, so the approver is never consulted.
  const planDeps: InstallFromRegistryDeps = {
    db: opts.db,
    extensionsDir: opts.extensionsDir,
    vault: opts.vault,
    fetch: opts.fetch,
    approve: () => Promise.resolve(false),
  };

  const daemon = new ExtensionAutoUpdater({
    cache,
    listInstalled: () => Promise.try(() => listInstalledRows(opts.db)),
    collect: (rows, signal) =>
      collectRegistryUpdates(
        {
          db: opts.db,
          fetch: fetchDeps,
          vault: opts.vault,
          verifyManifestSignature: verifySignedManifest,
          now: () => Date.now(),
        },
        rows,
        signal,
      ),
    // Detection solves each update's dependencies through its registries (I44); nothing is
    // installed or asked here, so the approver is never consulted.
    planUpdate: (update, newManifest, context) =>
      planUpdate(planDeps, update, newManifest, context),
    appendAudit: wrapAudit,
    intervalHours: opts.intervalHours,
    now: () => Date.now(),
    random: () => Math.random(),
  });

  const noopStop = async (_id: string): Promise<void> => {};
  const verifiedKeys = new Map<string, VerifiedUpdateKey>();

  /**
   * The apply's dependency step: an update applied without an approved plan may declare no
   * dependency; with one, the re-verified manifest must declare what the plan was solved from, and
   * exactly the approved packages are installed (`installUpdateDependencies`, I44). The edges are
   * the root's NEW full set and each added package's own.
   */
  const installApprovedDependencies = async (
    update: AvailableUpdate,
    plan: UpdatePlan | undefined,
    reverified: VerifiedUpdateKey | undefined,
    signal: AbortSignal,
  ): Promise<UpgradeDependencies> => {
    if (reverified === undefined) {
      throw new Error(
        `signature_failed: ${updateKey(update)} was not re-verified before its apply`,
      );
    }
    if (plan === undefined) {
      if (Object.keys(reverified.dependsOn ?? {}).length > 0) {
        throw new Error(
          `update_conflicts: ${updateKey(update)} declares dependencies but no approved plan was given`,
        );
      }
      return {
        edges: [{ id: update.id, version: update.toVersion, deps: [] }],
        rollback: () => [],
      };
    }
    const rootEdges = assertPlanMatchesManifest(update, plan, reverified.dependsOn);
    // Always, even when the approval listed nothing: it also refuses a plan that would install a
    // package the approval did not list, and re-checks the root's dependents.
    const added = await installUpdateDependencies(planDeps, update, plan, signal);
    const installed = new Set(added.installed.map((p) => `${p.id}@${p.version}`));
    return {
      edges: [
        rootEdges,
        ...plan.plan.nodes
          .filter((n) => installed.has(`${n.id}@${n.version}`))
          .map((n) => ({ id: n.id, version: n.version, deps: n.deps })),
      ],
      rollback: () => added.rollback(),
    };
  };

  const performUpgradeDeps: PerformUpgradeDeps = {
    extensionsRoot: opts.extensionsDir,
    signal: abortController.signal,
    reverifyManifest: async (update, signal) => {
      await opts.freshenTrust?.();
      verifiedKeys.set(
        updateKey(update),
        await reverifyUpdateManifest(fetchDeps, opts.vault, update, signal),
      );
    },
    fetchPackage: (update, signal) =>
      fetchRegistryBytes(
        fetchDeps,
        sourceRegistryOf(fetchDeps, update),
        update.packagePath,
        {
          method: "registry.package",
          extensionId: update.id,
          version: update.toVersion,
          maxBytes: MAX_TARBALL_BYTES,
        },
        signal,
      ),
    sha256OfPackage: sha256OfBytes,
    extractPackage,
    stopExtensionClient: opts.stopExtensionClient ?? noopStop,
    installDependencies: (update, plan, signal) =>
      installApprovedDependencies(update, plan, verifiedKeys.get(updateKey(update)), signal),
    dbUpdateExtensionRow,
  };

  const upgrade = createPerformUpgrade(performUpgradeDeps);
  const downgrade = createPerformDowngrade({
    extensionsRoot: opts.extensionsDir,
    stopExtensionClient: opts.stopExtensionClient ?? noopStop,
    // The restored version's edges (amendment 10), named from the extension's source registry; a
    // downgrade never fails over a registry name.
    restoredEdges: (update, restoredRoot) => [
      {
        id: update.id,
        version: update.toVersion,
        deps: namedDependencyEdges(fetchDeps, update, installedManifestDependsOn(restoredRoot)),
      },
    ],
    dbUpdateExtensionRow,
  });
  // `plan` is the plan the owner approved; the apply installs exactly its added packages.
  const performUpgrade = withUpdateAppliedHook(
    async (update: AvailableUpdate, plan?: UpdatePlan): Promise<UpgradeOutcome> => {
      // The root's edges are rewritten from the new manifest: a dependency it no longer declares
      // is reported as the downgrade reports one.
      const before = forwardDeps(opts.db, update.id).map((d) => d.id);
      let verified: VerifiedUpdateKey | undefined;
      try {
        await upgrade(update, plan);
        verified = verifiedKeys.get(updateKey(update));
      } finally {
        // Applied or failed, the key this attempt verified never outlives it: the next attempt
        // re-verifies from scratch.
        verifiedKeys.delete(updateKey(update));
      }
      // The new code may be signed by a rotated key: keep that key under its fingerprint and record
      // it on the row, so the boot pass and every spawn verify with it (I16).
      if (verified !== undefined) await recordVerifyingKey(opts, update.id, verified);
      return { orphanedDependencies: orphanedAfterEdgeRewrite(opts.db, update.id, before) };
    },
    opts.onUpdateApplied,
  );
  const performDowngrade = withUpdateAppliedHook(async (update): Promise<DowngradeOutcome> => {
    const before = forwardDeps(opts.db, update.id).map((d) => d.id);
    await downgrade(update);
    // The restored copy is signed by the key it was installed with: its declared one.
    recordDeclaredFingerprint(opts.db, update.id);
    return { orphanedDependencies: orphanedAfterEdgeRewrite(opts.db, update.id, before) };
  }, opts.onUpdateApplied);

  const deps: AutoUpdateRuntimeBag = {
    cache,
    forcePoll: () => daemon.pollOnce(),
    // The approval re-plans from the new version's declared dependencies, through its registries
    // (I44), with a fresh read of the source index.
    planUpdate: (cached) =>
      planUpdate(
        planDeps,
        cached,
        {
          id: cached.id,
          version: cached.toVersion,
          ...(cached.dependsOn === undefined ? {} : { dependsOn: cached.dependsOn }),
        },
        { signal: abortController.signal },
      ),
    updateRequirements: (cached, plan) => updateRequirementStatuses(opts, cached, plan),
    performUpgrade,
    performDowngrade,
    appendAudit: wrapAudit,
    getInstalledVersion: (id) =>
      Promise.try(() => {
        const row = listExtensions(opts.db).find((r) => r.id === id);
        return row?.version ?? null;
      }),
    hasPrevVersion: (id, version) =>
      Promise.try(() => {
        if (!listExtensions(opts.db).some((r) => r.id === id)) return false;
        return existsSync(prevVersionDir(opts.extensionsDir, id, version));
      }),
    qualityChangeNow: (cached, plan) => currentQualityChange(cached, plan),
    hasRunGrant: (id) => Promise.try(() => getRunGrant(opts.db, id) !== null),
    isRunGrantNarrowed: (id) => Promise.try(() => runGrantNarrowedFor(opts.db, id)),
    isSourceCurrent: (cached) =>
      Promise.try(() => currentSourceRegistry(fetchDeps, cached) !== undefined),
    // R6, asked at read time with the detector's own subject (the source registry, I44).
    verifiedPublisherOf: (cached) =>
      verifiedPublisherFor(opts.db, {
        publisherId: cached.publisherId ?? null,
        keyFingerprint: cached.publisherKeyFingerprint ?? null,
        source: { registry: cached.sourceRegistry, rootFingerprint: cached.rootFingerprint },
      }),
  };

  return { daemon, deps, abortController };
}

export { verifyTarballSha256 } from "./auto-update-apply.ts";
export {
  currentQualityChange,
  QUALITY_READ_DEADLINE_MS,
  runGrantNarrowedFor,
} from "./auto-update-approval-reads.ts";
export type {
  AutoUpdateInitOpts,
  AutoUpdateRuntime,
  AutoUpdateRuntimeBag,
} from "./auto-update-runtime-types.ts";
