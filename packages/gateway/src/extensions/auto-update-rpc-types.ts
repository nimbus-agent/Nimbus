/** What the `extension.checkForUpdates` and `extension.update` methods are handed. */

import type { SandboxPermissions } from "@nimbus-dev/registry-format";
import type { Logger } from "pino";
import type { AutoUpdateCache } from "./auto-update-cache.ts";
import type {
  ACTION_TYPE_AUTO_UPDATE,
  ACTION_TYPE_DOWNGRADE,
  AvailableUpdate,
  DowngradeOutcome,
  UpdatePlan,
  UpgradeOutcome,
} from "./auto-update-types.ts";
import type { ConnectorRequirementStatus } from "./connector-requirements.ts";
import type { AccessEvidence } from "./extension-evidence.ts";
import type { QualityChange } from "./registry/version-evidence.ts";
import type { VerifiedPublisher } from "./trust/verified-publisher.ts";
export interface PlannedAction {
  type: typeof ACTION_TYPE_AUTO_UPDATE | typeof ACTION_TYPE_DOWNGRADE;
  payload: Record<string, unknown>;
}

type GateResult = "proceed" | { status: "rejected" };

export interface AutoUpdateRpcDeps {
  cache: AutoUpdateCache;
  forcePoll: () => Promise<void>;
  gate: (action: PlannedAction) => Promise<GateResult>;
  /**
   * Solves a forward update's dependencies through its registries (`planUpdate`, I44) BEFORE the
   * owner is asked: the approval lists every package it adds, and the same plan is handed to the
   * apply. Throws when the update cannot be planned, which refuses it (`update_conflicts`).
   */
  planUpdate: (cached: AvailableUpdate) => Promise<UpdatePlan>;
  /**
   * Whether each connector the update newly requires (the root's added requirements and every
   * added package's) is connected, read before the owner is asked. Absent, or throwing ⇒ none
   * shown; requirement status never refuses an update.
   */
  updateRequirements?: (
    cached: AvailableUpdate,
    plan: UpdatePlan,
  ) => Promise<readonly ConnectorRequirementStatus[] | undefined>;
  /**
   * Applies an approved forward update with the plan its approval listed; reports the dependencies
   * its new version no longer declares that are now needed by nothing.
   */
  performUpgrade: (cached: AvailableUpdate, plan: UpdatePlan) => Promise<UpgradeOutcome>;
  /** Restores the previous version and its edges; reports the dependencies it left orphaned. */
  performDowngrade: (cached: AvailableUpdate) => Promise<DowngradeOutcome>;
  appendAudit: (type: string, payload: Record<string, unknown>) => Promise<void>;
  getInstalledVersion: (id: string) => Promise<string | null>;
  hasPrevVersion: (id: string, version: string) => Promise<boolean>;
  /**
   * Whether the extension holds a run grant. A grant names one version + tree digest, so an update
   * leaves it stale and the prompt says so (`runGrantNote`). Absent ⇒ no note.
   */
  hasRunGrant?: (id: string) => Promise<boolean>;
  /**
   * Whether the run grant's network is narrower than the installed manifest declares (the owner
   * approved with `--network`, I52), compared by parse key. Read only when there is a grant, and
   * only to add one sentence to `runGrantNote`. Absent, or throwing ⇒ not narrowed.
   */
  isRunGrantNarrowed?: (id: string) => Promise<boolean>;
  /**
   * What the update, once applied, reaches on this machine: the installed manifest's permissions
   * after the diff together with the added packages' (`addedUnion`), as network reach and the
   * predicted file outcome. `undefined` means the manifest could not be read (the installed one, or the rollback target's); the
   * approval then says so. Absent => the approval carries neither field. It never refuses.
   */
  updateAccess?: (
    cached: AvailableUpdate,
    addedUnion: SandboxPermissions | undefined,
    direction: "upgrade" | "downgrade",
  ) => AccessEvidence | undefined;
  /**
   * The score comparison for a forward update, read again just before the owner is asked (the
   * cached one may be hours old) from the plan's verified root index. It never rejects, and the
   * approval states it and never refuses on it. Absent ⇒ the approval carries no such field.
   */
  qualityChangeNow?: (cached: AvailableUpdate, plan: UpdatePlan) => Promise<QualityChange>;
  /**
   * Whether the update's source registry still exists with the root fingerprint it was detected
   * under. Absent ⇒ not checked here (apply still re-checks it).
   */
  isSourceCurrent?: (cached: AvailableUpdate) => Promise<boolean>;
  /**
   * The verified publisher (R6) of a cached update's key, asked each time an update is served or
   * prompted — never stored on the cache entry, so a verification replaced or a key revoked after
   * detection takes the badge away at once. Absent ⇒ every update shows as unverified.
   */
  verifiedPublisherOf?: (cached: AvailableUpdate) => VerifiedPublisher | null;
  /** Test seam: where an incomplete update or downgrade rollback is warned; absent means this module's logger. */
  logger?: Pick<Logger, "warn">;
}
