/**
 * What an update's approval states beyond the version itself: the score comparison, the connectors
 * it newly requires and whether the run grant was narrowed. Each is a line of information; none
 * decides whether the update applies.
 */

import type { Database } from "bun:sqlite";
import { listExtensions } from "../automation/extension-store.ts";
import type { AutoUpdateInitOpts } from "./auto-update-runtime-types.ts";
import type { AvailableUpdate, UpdatePlan } from "./auto-update-types.ts";
import {
  type ConnectorRequirementInput,
  type ConnectorRequirementStatus,
  connectorRequirementStatuses,
} from "./connector-requirements.ts";
import { isNetworkNarrowed } from "./network-entry-key.ts";
import { declaredNetworkFor } from "./observation/declared-network.ts";
import {
  compareVersionQuality,
  type QualityChange,
  qualityUnreadable,
} from "./registry/version-evidence.ts";
/**
 * Whether the extension's stored run grant names a narrower network than its verified installed
 * manifest declares (the owner approved with `--network`, I52), compared by parse key exactly as
 * `nimbus extension audit`'s `narrowed` is. False with no grant, a grant approved for another
 * version or whose stored JSON is unreadable, no installed row, or a manifest that cannot be read
 * and verified (then nothing trustworthy says what was declared). It feeds one
 * sentence of an update's approval note and decides nothing.
 */
export function runGrantNarrowedFor(db: Database, id: string): boolean {
  const installed = listExtensions(db);
  const row = installed.find((r) => r.id === id);
  if (row === undefined) return false;
  const declared = declaredNetworkFor(db, id, row.version, installed);
  return (
    declared.from === "manifest" &&
    declared.approved !== undefined &&
    isNetworkNarrowed(declared.entries, declared.approved)
  );
}

/** A line of information must not spend the desktop's 30 s call budget on a dropped network. */
export const QUALITY_READ_DEADLINE_MS = 5_000;

/**
 * The score comparison for an update, from the plan's resolver's verified root index (the memoised
 * read: an update with dependencies already made it for the plan, one without makes it here, one
 * verified read with its own egress row, before the prompt). Any failure is stated as unreadable;
 * an id the index no longer lists reads as `candidate-gone`. Never rejects.
 */
export async function currentQualityChange(
  cached: AvailableUpdate,
  plan: UpdatePlan,
  deadlineMs: number = QUALITY_READ_DEADLINE_MS,
): Promise<QualityChange> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("quality read deadline")), deadlineMs);
    });
    const read = plan.resolver.readRootIndex();
    // The losing read must never surface as an unhandled rejection.
    read.catch(() => undefined);
    const index = await Promise.race([read, deadline]);
    const versions = index.extensions[cached.id]?.versions ?? {};
    return compareVersionQuality(versions, cached.fromVersion, cached.toVersion);
  } catch {
    return qualityUnreadable();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The connectors an update newly requires (the root's added requirements, and each added package's
 * from its VERIFIED manifest), with their status. The added packages are pending installs, so a
 * connector one of them will own is never shown as connected. Undefined when it cannot be computed.
 */
export async function updateRequirementStatuses(
  opts: AutoUpdateInitOpts,
  update: AvailableUpdate,
  plan: UpdatePlan,
): Promise<ConnectorRequirementStatus[] | undefined> {
  const added = plan.addedPackages.flatMap((a) => {
    const verified = plan.resolver.verified(a.id, a.version);
    return verified === undefined ? [] : [verified];
  });
  const required: ConnectorRequirementInput[] = [
    ...(update.addedRequirements === undefined || update.addedRequirements.length === 0
      ? []
      : [{ extensionId: update.id, connectors: update.addedRequirements }]),
    ...added.flatMap((v) =>
      v.manifest.requires === undefined
        ? []
        : [{ extensionId: v.manifest.id, connectors: v.manifest.requires.connectors }],
    ),
  ];
  try {
    return await connectorRequirementStatuses(
      {
        db: opts.db,
        vault: opts.vault,
        pendingInstalls: added.map((v) => ({
          manifest: v.manifest,
          sourceRootFingerprint: v.reg.rootFingerprint,
        })),
      },
      required,
    );
  } catch {
    return undefined;
  }
}
