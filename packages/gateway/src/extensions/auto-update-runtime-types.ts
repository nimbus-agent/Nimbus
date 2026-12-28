/** What the auto-update runtime is built from, and the surface it offers the IPC layer. */

import type { Database } from "bun:sqlite";
import type { NimbusVault } from "../vault/index.ts";
import type { ExtensionAutoUpdater } from "./auto-update.ts";
import type { AutoUpdateCache } from "./auto-update-cache.ts";
import type {
  AvailableUpdate,
  DowngradeOutcome,
  UpdatePlan,
  UpgradeOutcome,
} from "./auto-update-types.ts";
import type { ConnectorRequirementStatus } from "./connector-requirements.ts";
import type { RegistryFetchDeps } from "./registry/registry-fetch.ts";
import type { QualityChange } from "./registry/version-evidence.ts";
import type { VerifiedPublisher } from "./trust/verified-publisher.ts";
export interface AutoUpdateInitOpts {
  db: Database;
  vault: NimbusVault;
  extensionsDir: string;
  dataDir: string;
  /**
   * The registry fetch deps `platform/assemble/extension-boot.ts` also hands the `registry.*` methods —
   * the SAME object, so the daemon, install, search and `registry add|refresh` obey ONE air-gap switch.
   */
  fetch: Omit<RegistryFetchDeps, "db">;
  intervalHours: number;
  stopExtensionClient?: (extensionId: string) => Promise<void>;
  /**
   * Called once an upgrade or downgrade has been APPLIED (row rewritten, client stopped). The
   * extension sync host refreshes here: the run grant now names the old version, so its sync is
   * unregistered and the index id paused with the re-approve reason. Never called on a failure.
   */
  onUpdateApplied?: (extensionId: string) => void;
  /**
   * Trust layer "fresh before acting" (spec § 6.2): refreshes the trust feed best-effort before an
   * update is re-verified for apply. Must not reject.
   */
  freshenTrust?: () => Promise<unknown>;
}

export interface AutoUpdateRuntimeBag {
  cache: AutoUpdateCache;
  forcePoll: () => Promise<void>;
  /** Plans a forward update for its approval (`registry/install-from-registry.ts` `planUpdate`, I44). */
  planUpdate: (cached: AvailableUpdate) => Promise<UpdatePlan>;
  /** The connectors an update newly requires, with their status; absent ⇒ none shown. */
  updateRequirements?: (
    cached: AvailableUpdate,
    plan: UpdatePlan,
  ) => Promise<readonly ConnectorRequirementStatus[] | undefined>;
  /**
   * The approval passes the plan it listed (`auto-update-rpc.ts` always does); a direct caller
   * (a test) may omit it.
   */
  performUpgrade: (cached: AvailableUpdate, plan?: UpdatePlan) => Promise<UpgradeOutcome>;
  /** Restores the previous version and its edges; reports the dependencies it left needed by nothing. */
  performDowngrade: (cached: AvailableUpdate) => Promise<DowngradeOutcome>;
  appendAudit: (type: string, payload: Record<string, unknown>) => Promise<void>;
  getInstalledVersion: (id: string) => Promise<string | null>;
  hasPrevVersion: (id: string, version: string) => Promise<boolean>;
  /** The score comparison re-read just before the approval (never rejects); absent ⇒ none stated. */
  qualityChangeNow?: (cached: AvailableUpdate, plan: UpdatePlan) => Promise<QualityChange>;
  /** Optional for test bags; the production bag (below) always answers from the run-grant store. */
  hasRunGrant?: (id: string) => Promise<boolean>;
  /** Whether the run grant's network is narrower than the installed manifest (I52); for the note only. */
  isRunGrantNarrowed?: (id: string) => Promise<boolean>;
  /** Whether the update's source registry still exists under the detected root fingerprint. */
  isSourceCurrent?: (cached: AvailableUpdate) => Promise<boolean>;
  /** The verified publisher (R6) of an update's key, asked at read time; never cached. */
  verifiedPublisherOf?: (cached: AvailableUpdate) => VerifiedPublisher | null;
}

export interface AutoUpdateRuntime {
  daemon: ExtensionAutoUpdater;
  deps: AutoUpdateRuntimeBag;
  abortController: AbortController;
}
