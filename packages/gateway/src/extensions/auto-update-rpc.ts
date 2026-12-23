import { isValidSemver } from "@nimbus-dev/registry-format";
import { scrubbedPino } from "../platform/gateway-log-file.ts";
import {
  type ApprovedUpdatePlan,
  accessFields,
  buildUpdateAction,
  planForApproval,
  qualityFields,
  runGrantNoteInputs,
  updateBadge,
} from "./auto-update-approval.ts";
import type { AutoUpdateRpcDeps } from "./auto-update-rpc-types.ts";
import type {
  AutoUpdateFailPhase,
  AvailableUpdate,
  UpdateApplyResult,
} from "./auto-update-types.ts";
import { reportIncompleteRollback, rollbackIncompleteDetail } from "./install-from-local.ts";

export { runGrantNoteFor, STARTER_PACK_UPDATE_NOTE } from "./auto-update-approval.ts";
export type { AutoUpdateRpcDeps } from "./auto-update-rpc-types.ts";

const autoUpdateRpcLog = scrubbedPino({
  name: "auto-update-rpc",
  level: process.env["NIMBUS_LOG_LEVEL"] ?? "info",
});

const mutex = new Map<string, Promise<void>>();

async function resolveUpdateTarget(
  params: Record<string, unknown>,
  deps: AutoUpdateRpcDeps,
): Promise<
  { cached: AvailableUpdate; isDowngrade: boolean; installed: string } | UpdateApplyResult
> {
  const id = typeof params["id"] === "string" ? params["id"] : "";
  const toVersion = typeof params["toVersion"] === "string" ? params["toVersion"] : "";
  if (id === "" || toVersion === "") {
    return { applied: false, reason: "cache_miss" };
  }

  const cached = deps.cache.get(id);
  if (cached?.toVersion !== toVersion) {
    return { applied: false, reason: "cache_miss" };
  }

  // The checks run in this order, each phase a step below; the first refusal wins.
  const accepted = acceptedKeyFor(params, cached);
  const unverified = refuseUnverified(cached, accepted);
  if (unverified !== undefined) return unverified;

  const installed = await deps.getInstalledVersion(id);
  if (installed === null) {
    return { applied: false, reason: "cache_miss" };
  }
  if (installed === toVersion) {
    return { applied: false, reason: "same_version" };
  }

  const isDowngrade = isStringSemverLess(toVersion, installed);
  const refused = isDowngrade
    ? await refuseDowngradeTarget(deps, id, toVersion)
    : await refuseForwardTarget(deps, cached, installed);
  if (refused !== undefined) return refused;
  return {
    cached: accepted === undefined ? cached : { ...cached, acceptedPublisherKey: accepted },
    isDowngrade,
    installed,
  };
}

/** Phase 1: an update whose publisher key or signature did not verify at detection. */
function refuseUnverified(
  cached: AvailableUpdate,
  accepted: string | undefined,
): UpdateApplyResult | undefined {
  if (cached.verificationStatus === "publisher_key_conflict" && accepted === undefined) {
    return {
      applied: false,
      reason: "publisher_key_conflict",
      hint: `registry ${cached.sourceRegistry} names publisher key ${cached.publisherKeyFingerprint ?? "?"}, which no rotation from a key this gateway trusts and no Nimbus verification vouches for; to apply it anyway, pass --accept-publisher-key ${cached.publisherKeyFingerprint ?? "<fingerprint>"}`,
    };
  }
  if (cached.verificationStatus === "signature_failed") {
    return { applied: false, reason: "signature_failed" };
  }
  return undefined;
}

/** Phase 2 (forward): the version it was detected against, and its source registry. */
async function refuseForwardTarget(
  deps: AutoUpdateRpcDeps,
  cached: AvailableUpdate,
  installed: string,
): Promise<UpdateApplyResult | undefined> {
  // A forward update detected from another version than the one installed now would roll back to
  // the wrong `prev/<fromVersion>`: refused before the owner is asked (and again under the mutex).
  if (installed !== cached.fromVersion) {
    return { applied: false, reason: "cache_miss" };
  }
  // A forward update comes only from its source registry (spec § 8.3): one removed or re-pinned
  // since detection offers nothing, and saying so is clearer than a later signature failure.
  if (deps.isSourceCurrent !== undefined && !(await deps.isSourceCurrent(cached))) {
    return {
      applied: false,
      reason: "source_registry_changed",
      hint: `source registry ${cached.sourceRegistry} was removed or re-pinned since this update was detected`,
    };
  }
  return undefined;
}

/** Phase 2 (downgrade): the previous version must still be on disk. */
async function refuseDowngradeTarget(
  deps: AutoUpdateRpcDeps,
  id: string,
  toVersion: string,
): Promise<UpdateApplyResult | undefined> {
  const ok = await deps.hasPrevVersion(id, toVersion);
  return ok ? undefined : { applied: false, reason: "downgrade_unavailable" };
}

/**
 * `--accept-publisher-key`: the exact fingerprint of the key the cached update names, or nothing.
 * A different value is refused outright, never read as acceptance of whatever key the index names.
 */
function acceptedKeyFor(
  params: Record<string, unknown>,
  cached: AvailableUpdate,
): string | undefined {
  const v = params["acceptPublisherKey"];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || v !== cached.publisherKeyFingerprint) {
    throw new Error(
      `--accept-publisher-key must name the key this update is signed with (${cached.publisherKeyFingerprint ?? "unknown"}); nothing was accepted`,
    );
  }
  // Only an unvouched change needs (or records) the owner's acceptance: a rotation- or
  // Nimbus-vouched one keeps saying what vouched for it.
  return cached.verificationStatus === "publisher_key_conflict" ? v : undefined;
}

/**
 * Whether what the approval was planned against moved before the mutex was taken: the extension
 * is no longer at the version it had when the owner was asked or at the update's `fromVersion`, a
 * package the plan adds has been installed since, or an installed package the plan relies on was
 * removed or is now at another version. Each way the approved plan no longer describes the apply.
 */
async function movedSinceApproval(
  cached: AvailableUpdate,
  installedAtGate: string,
  approved: ApprovedUpdatePlan,
  deps: AutoUpdateRpcDeps,
): Promise<boolean> {
  const installed = await deps.getInstalledVersion(cached.id);
  if (installed !== installedAtGate || installed !== cached.fromVersion) return true;
  for (const added of approved.plan.addedPackages) {
    if ((await deps.getInstalledVersion(added.id)) !== null) return true; // NOSONAR S9382: a few reads, in plan order
  }
  const reliedOn = approved.plan.plan.nodes.filter((n) => !n.newlyInstalled && n.id !== cached.id);
  for (const node of reliedOn) {
    if ((await deps.getInstalledVersion(node.id)) !== node.version) return true; // NOSONAR S9382: a few reads, in plan order
  }
  return false;
}

/**
 * The applied result: what the approved plan added and the requirements the approval showed, and
 * the dependencies the update or downgrade left orphaned.
 */
function appliedResult(
  cached: AvailableUpdate,
  approved: ApprovedUpdatePlan | undefined,
  orphaned: readonly string[] = [],
  grantDropped = false,
): UpdateApplyResult {
  const shown = approved?.shown ?? [];
  const requirements = approved?.requirements ?? [];
  return {
    applied: true,
    jobId: cached.manifestHash.slice(0, 16),
    ...(shown.length > 0 && {
      addedPackages: shown.map((p) => ({
        id: p.id,
        version: p.version,
        registry: p.registry,
        kind: p.kind,
      })),
    }),
    ...(requirements.length > 0 && { connectorRequirements: requirements }),
    ...(orphaned.length > 0 && { orphanedDependencies: [...orphaned] }),
    ...(grantDropped && { grantDropped: true }),
    ...(cached.toStarterPack === true &&
      approved !== undefined && { rootKind: "starter-pack" as const }),
  };
}

/** `approved` is the forward update's plan; undefined exactly for a downgrade. */
async function applyUpdateUnderMutex(
  cached: AvailableUpdate,
  installedAtGate: string,
  approved: ApprovedUpdatePlan | undefined,
  hadRunGrant: boolean,
  deps: AutoUpdateRpcDeps,
): Promise<UpdateApplyResult> {
  const isDowngrade = approved === undefined;
  if (mutex.has(cached.id)) {
    return { applied: false, reason: "update_in_flight" };
  }
  let releaseMutex: () => void = () => {};
  const slot = new Promise<void>((res) => {
    releaseMutex = res;
  });
  mutex.set(cached.id, slot);
  try {
    if (
      approved !== undefined &&
      (await movedSinceApproval(cached, installedAtGate, approved, deps))
    ) {
      // The owner re-runs the update, and is asked about the plan as it now stands.
      return { applied: false, reason: "cache_miss" };
    }
    let orphaned: readonly string[] = [];
    if (approved === undefined) {
      ({ orphanedDependencies: orphaned } = await deps.performDowngrade(cached));
      await deps.appendAudit("extension.downgrade.applied", {
        id: cached.id,
        fromVersion: cached.fromVersion,
        toVersion: cached.toVersion,
      });
    } else {
      ({ orphanedDependencies: orphaned } = await deps.performUpgrade(cached, approved.plan));
      await deps.appendAudit("extension.autoUpdate.applied", {
        id: cached.id,
        fromVersion: cached.fromVersion,
        toVersion: cached.toVersion,
        channel: cached.channel,
      });
    }
    deps.cache.remove(cached.id);
    return appliedResult(cached, approved, orphaned, !isDowngrade && hadRunGrant);
  } catch (e) {
    const phase = e instanceof Error ? extractPhase(e.message) : "internal_error";
    // A rollback that left packages behind is named, never swallowed (e.g. a `swap_failed`): warned
    // with every failed step, in the audit message, and to the owner as `detail`.
    const note = reportIncompleteRollback(deps.logger ?? autoUpdateRpcLog, cached.id, e);
    const detail = rollbackIncompleteDetail(e);
    await deps.appendAudit(
      isDowngrade ? "extension.downgrade.failed" : "extension.autoUpdate.failed",
      {
        id: cached.id,
        fromVersion: cached.fromVersion,
        toVersion: cached.toVersion,
        phase,
        message: `${e instanceof Error ? e.message : String(e)}${note}`,
      },
    );
    // The owner sees the phase the audit row records (a tampered package is `sha256_mismatch`).
    return { applied: false, reason: phase, ...(detail === "" ? {} : { detail }) };
  } finally {
    mutex.delete(cached.id);
    releaseMutex();
  }
}

async function handleExtensionUpdate(
  params: Record<string, unknown>,
  deps: AutoUpdateRpcDeps,
): Promise<UpdateApplyResult> {
  const target = await resolveUpdateTarget(params, deps);
  if (!("cached" in target)) {
    return target;
  }
  const { cached, isDowngrade, installed } = target;

  // A forward update is planned BEFORE the owner is asked, so the approval lists every package it
  // adds (spec § 4); the same plan is what the apply gets. A downgrade installs nothing new.
  let approved: ApprovedUpdatePlan | undefined;
  if (!isDowngrade) {
    const planned = await planForApproval(cached, deps);
    if ("applied" in planned) return planned;
    approved = planned;
  }

  const { hasRunGrant, isNarrowed } = await runGrantNoteInputs(cached.id, deps);
  const gateResult = await deps.gate(
    buildUpdateAction(
      cached,
      isDowngrade,
      hasRunGrant,
      isNarrowed,
      updateBadge(cached, deps),
      approved,
      {
        ...accessFields(cached, approved, deps, isDowngrade),
        ...(await qualityFields(cached, approved, deps)),
      },
    ),
  );
  if (gateResult !== "proceed") {
    return { applied: false, reason: "user_rejected" };
  }

  return applyUpdateUnderMutex(cached, installed, approved, hasRunGrant, deps);
}

export async function dispatchAutoUpdateRpc(
  method: string,
  params: Record<string, unknown>,
  deps: AutoUpdateRpcDeps,
): Promise<unknown> {
  if (method === "extension.checkForUpdates") {
    if (params["force"] === true) {
      await deps.forcePoll();
    }
    return deps.cache.list().map((u) => ({ ...u, verifiedPublisher: updateBadge(u, deps) }));
  }

  if (method === "extension.update") {
    return handleExtensionUpdate(params, deps);
  }

  throw new Error(`unknown method: ${method}`);
}

export class InvalidVersionFormat extends Error {
  constructor(version: string) {
    super(`unsupported version format: ${version} (expected strict SemVer 2.0.0)`);
    this.name = "InvalidVersionFormat";
  }
}

/** The index's own strict SemVer 2.0.0 rule (`@nimbus-dev/registry-format`), prerelease tags included. */
export function assertStrictSemver(v: string): void {
  if (!isValidSemver(v)) throw new InvalidVersionFormat(v);
}

/** SemVer 2.0.0 precedence, so `1.1.0-beta.1` < `1.1.0` and a prerelease can be updated to or from. */
function isStringSemverLess(a: string, b: string): boolean {
  assertStrictSemver(a);
  assertStrictSemver(b);
  return Bun.semver.order(a, b) < 0;
}

function extractPhase(message: string): AutoUpdateFailPhase | "internal_error" {
  // First: a block's message quotes the statement's reason, which could contain any other word.
  if (message.startsWith("trust_blocked")) return "trust_blocked";
  if (message.startsWith("update_conflicts")) return "update_conflicts";
  if (message.includes("source_registry_changed")) return "source_registry_changed";
  if (message.includes("sha256_mismatch")) return "sha256_mismatch";
  if (message.includes("package_hash_mismatch")) return "package_hash_mismatch";
  // An unreadable package is not a readable one with a wrong hash, so it gets its own phase.
  if (message.includes("package_hash_unreadable")) return "package_hash_unreadable";
  if (message.includes("signature_failed")) return "signature_failed";
  if (message.includes("swap_failed")) return "swap_failed";
  if (message.includes("downgrade_unavailable")) return "downgrade_unavailable";
  if (message.includes("download")) return "download_failed";
  if (message.includes("extract")) return "extract_failed";
  return "internal_error";
}

export function _resetAutoUpdateMutexForTests(): void {
  mutex.clear();
}
