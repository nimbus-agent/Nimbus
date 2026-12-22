/**
 * What the owner is shown before an update or a downgrade: the planned packages, the run-grant note,
 * the publisher badge and key change, reach and score. It builds the prompt and applies nothing.
 */

import { isStarterPack, publisherKeyFingerprint, RegistryError } from "@nimbus-dev/registry-format";
import { updateConflictsHint } from "./auto-update.ts";
import type { AutoUpdateRpcDeps, PlannedAction } from "./auto-update-rpc-types.ts";
import {
  ACTION_TYPE_AUTO_UPDATE,
  ACTION_TYPE_DOWNGRADE,
  type AvailableUpdate,
  type ShownAddedPackage,
  type UpdateApplyResult,
  type UpdatePlan,
} from "./auto-update-types.ts";
import type { ConnectorRequirementStatus } from "./connector-requirements.ts";
import { type AccessEvidence, UNREADABLE_MANIFEST_TEXT } from "./extension-evidence.ts";
import { planPermissionsUnion, renderUpdatePlan, withNeedsBlock } from "./install-plan-text.ts";
import { type QualityChange, qualityUnreadable } from "./registry/version-evidence.ts";
import { keyChangeNote } from "./trust/publisher-key-decision.ts";
import { publisherBadgeText, type VerifiedPublisher } from "./trust/verified-publisher.ts";
/**
 * The consent note an update shows when it will leave the extension's run grant stale. When the
 * owner had narrowed that grant's network (I52), the note also says the narrowing does not carry
 * over: the next approval is asked over everything the new version declares.
 */
export function runGrantNoteFor(id: string, isNarrowed: boolean): string {
  const base = `Running the new version will need a new \`nimbus extension approve ${id}\`.`;
  return isNarrowed
    ? `${base} The earlier network narrowing is not carried over: the new approval starts from everything the new version declares.`
    : base;
}

/** Whether the run grant was narrowed, for the note only: a reader that throws reads as not narrowed. */
async function runGrantNarrowed(id: string, deps: AutoUpdateRpcDeps): Promise<boolean> {
  try {
    return (await deps.isRunGrantNarrowed?.(id)) === true;
  } catch {
    return false;
  }
}

/**
 * What the update's run-grant note needs: whether there is a grant to leave stale, and (only then)
 * whether its network was narrowed.
 */
export async function runGrantNoteInputs(
  id: string,
  deps: AutoUpdateRpcDeps,
): Promise<{ hasRunGrant: boolean; isNarrowed: boolean }> {
  const hasRunGrant = (await deps.hasRunGrant?.(id)) === true;
  return { hasRunGrant, isNarrowed: hasRunGrant && (await runGrantNarrowed(id, deps)) };
}

/**
 * The consent note an update shows when it turns an extension holding a run grant into a starter
 * pack: the grant goes, and `approve` refuses a pack, so the re-approve note would mislead.
 */
export const STARTER_PACK_UPDATE_NOTE =
  "The new version is a starter pack: it has no code to run, and its approval to run is removed.";

/** R6 for an update: never a badge for code whose signature did not verify. */
export function updateBadge(
  cached: AvailableUpdate,
  deps: AutoUpdateRpcDeps,
): VerifiedPublisher | null {
  if (cached.verificationStatus !== "verified") return null;
  return deps.verifiedPublisherOf?.(cached) ?? null;
}

function publisherChangeFields(cached: AvailableUpdate): Record<string, unknown> {
  const change = cached.publisherKeyChange;
  if (change === undefined) return {};
  const via = cached.acceptedPublisherKey === undefined ? (change.via ?? "rotation") : "owner";
  return {
    publisherChange: { from: [...change.from], to: change.to, via },
    publisherChangeNote: keyChangeNote(change, via),
  };
}

/** A forward update as the owner approved it: the plan, and what its approval showed of it. */
export interface ApprovedUpdatePlan {
  readonly plan: UpdatePlan;
  readonly shown: readonly ShownAddedPackage[];
  readonly requirements: readonly ConnectorRequirementStatus[];
}

/**
 * Every package the plan adds, as the approval shows it, from the resolver's VERIFIED manifest.
 * A package to be installed with no verified manifest refuses the update here, before the owner
 * is asked: the approval never understates what is installed (spec § 4).
 */
function shownAddedPackages(plan: UpdatePlan): ShownAddedPackage[] {
  return plan.addedPackages.map((added) => {
    const verified = plan.resolver.verified(added.id, added.version);
    if (verified === undefined) {
      throw new RegistryError(
        "ERR_REGISTRY_INSTALL_REFUSED",
        `${added.id}@${added.version} would be installed but has no verified manifest to show in the approval`,
      );
    }
    const { manifest } = verified;
    const pc = verified.publisherChange;
    return {
      id: added.id,
      version: added.version,
      requiredBy: plan.plan.nodes.flatMap((from) =>
        from.deps.filter((d) => d.id === added.id).map((d) => ({ from: from.id, range: d.range })),
      ),
      registry: added.registry,
      registryUrl: added.registryUrl,
      // Fingerprints only, never a `*Key`-named field (the consent display redacts those).
      publisher:
        manifest.publisher === undefined
          ? null
          : {
              id: manifest.publisher.id,
              fingerprint: publisherKeyFingerprint(verified.publisherKey),
            },
      ...(verified.verifiedPublisher === null
        ? {}
        : { publisherBadge: publisherBadgeText(verified.verifiedPublisher) }),
      ...(pc === null
        ? {}
        : {
            publisherChange: { ...pc.change, via: pc.via },
            publisherChangeNote: keyChangeNote(pc.change, pc.via),
          }),
      permissions: manifest.permissions,
      newlyInstalled: true,
      kind: isStarterPack(manifest) ? "starter-pack" : "extension",
    };
  });
}

/**
 * Plans a forward update for its approval, or the `update_conflicts` refusal (one line per
 * conflict) when it cannot be planned. Nothing is fetched beyond the verified index and manifests.
 */
export async function planForApproval(
  cached: AvailableUpdate,
  deps: AutoUpdateRpcDeps,
): Promise<ApprovedUpdatePlan | UpdateApplyResult> {
  let plan: UpdatePlan;
  let shown: ShownAddedPackage[];
  try {
    plan = await deps.planUpdate(cached);
    shown = shownAddedPackages(plan);
  } catch (e) {
    return {
      applied: false,
      reason: "update_conflicts",
      hint: updateConflictsHint(e),
    };
  }
  let requirements: readonly ConnectorRequirementStatus[] = [];
  try {
    requirements = (await deps.updateRequirements?.(cached, plan)) ?? [];
  } catch {
    // Requirement status never refuses an update: the approval then shows no `Needs:` block.
  }
  return { plan, shown, requirements };
}

/**
 * The approval fields of what a forward update adds: the packages (each once, as the plan text's
 * blocks; the desktop renders the structured list), their permissions together, the connector
 * requirements, and the rendered `planText`. None when the update adds nothing, so such an update
 * is asked exactly as before.
 */
function addedFields(approved: ApprovedUpdatePlan | undefined): Record<string, unknown> {
  if (approved === undefined) return {};
  const { shown, requirements } = approved;
  const union = planPermissionsUnion(shown);
  const planText = withNeedsBlock(
    shown.length === 0 ? undefined : renderUpdatePlan(shown, union),
    requirements,
  );
  return {
    ...(shown.length > 0 && { addedPackages: shown, planPermissions: union }),
    ...(requirements.length > 0 && { connectorRequirements: requirements }),
    ...(planText !== undefined && { planText }),
  };
}

/**
 * The reach and file-outcome fields of an update approval. A reader that fails, or throws, is
 * stated in both fields: the approval is never failed by it, and never silent about it.
 */
export function accessFields(
  cached: AvailableUpdate,
  approved: ApprovedUpdatePlan | undefined,
  deps: AutoUpdateRpcDeps,
  isDowngrade: boolean,
): Record<string, unknown> {
  if (deps.updateAccess === undefined) return {};
  const added =
    approved !== undefined && approved.shown.length > 0
      ? planPermissionsUnion(approved.shown)
      : undefined;
  let evidence: AccessEvidence | undefined;
  try {
    evidence = deps.updateAccess(cached, added, isDowngrade ? "downgrade" : "upgrade");
  } catch {
    evidence = undefined;
  }
  if (evidence === undefined) {
    return { networkReach: UNREADABLE_MANIFEST_TEXT, fileAccess: UNREADABLE_MANIFEST_TEXT };
  }
  return { networkReach: evidence.networkReach, fileAccess: evidence.fileAccess };
}

/**
 * The approval's score-comparison field of a forward update. The dep is an injection point, so a
 * rejection (or a throw) is stated as unreadable and the approval proceeds. A downgrade carries
 * none: a rollback target's score says nothing about a decision to go back.
 */
export async function qualityFields(
  cached: AvailableUpdate,
  approved: ApprovedUpdatePlan | undefined,
  deps: AutoUpdateRpcDeps,
): Promise<Record<string, unknown>> {
  if (deps.qualityChangeNow === undefined || approved === undefined) return {};
  let change: QualityChange;
  try {
    change = await deps.qualityChangeNow(cached, approved.plan);
  } catch {
    change = qualityUnreadable();
  }
  return { qualityChange: change.text };
}

export function buildUpdateAction(
  cached: AvailableUpdate,
  isDowngrade: boolean,
  hasRunGrant: boolean,
  isNarrowed: boolean,
  badge: VerifiedPublisher | null,
  approved: ApprovedUpdatePlan | undefined,
  access: Record<string, unknown>,
): PlannedAction {
  return {
    type: isDowngrade ? ACTION_TYPE_DOWNGRADE : ACTION_TYPE_AUTO_UPDATE,
    payload: {
      id: cached.id,
      displayName: cached.displayName,
      fromVersion: cached.fromVersion,
      toVersion: cached.toVersion,
      channel: cached.channel,
      changelog: cached.changelog,
      publisherStatus: cached.publisherStatus,
      // The desktop labels the SIGNATURE from this, never `publisherStatus` as "publisher: verified".
      verificationStatus: cached.verificationStatus,
      addedPermissions: {
        network: cached.permissionDiff.network.added,
        filesystem: {
          read: cached.permissionDiff.filesystem.read.added,
          write: cached.permissionDiff.filesystem.write.added,
        },
      },
      removedPermissions: {
        network: cached.permissionDiff.network.removed,
        filesystem: {
          read: cached.permissionDiff.filesystem.read.removed,
          write: cached.permissionDiff.filesystem.write.removed,
        },
      },
      manifestHash: cached.manifestHash,
      signatureB64: cached.signatureB64,
      // Never `*Key`-named: the executor's prompt redacts such fields (`SENSITIVE_PAYLOAD_KEY`).
      sourceRegistry: cached.sourceRegistry,
      rootFingerprint: cached.rootFingerprint,
      ...(hasRunGrant && {
        runGrantNote:
          cached.toStarterPack === true
            ? STARTER_PACK_UPDATE_NOTE
            : runGrantNoteFor(cached.id, isNarrowed),
      }),
      // A publisher key change, stated in the prompt (fingerprints only; never `*Key`-named).
      ...publisherChangeFields(cached),
      // A downgrade restores a local previous version, which the update's key does not describe.
      ...(!isDowngrade && { verifiedPublisher: badge, publisherBadge: publisherBadgeText(badge) }),
      ...addedFields(approved),
      ...access,
    },
  };
}
