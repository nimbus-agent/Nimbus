/** What the `registry.*` methods are given: the gateway seams and the reply wrappers. */

import type { Database } from "bun:sqlite";
import type { Logger } from "pino";
import type { ConnectorRequirementStatusesFn } from "../../extensions/connector-requirements.ts";
import type { ContinuityEntry } from "../../extensions/continuity/continuity-table.ts";
import type { ExtensionEvidenceDeps } from "../../extensions/extension-evidence.ts";
import type { RegistryFetchDeps } from "../../extensions/registry/registry-fetch.ts";
import type { FreshenHandle } from "../../extensions/trust/trust-freshen.ts";
import type { NimbusVault } from "../../vault/index.ts";

/** The local owner's HITL gate (`ToolExecutor.gate`): `true` only for "proceed". */
export type RegistryOwnerGate = (action: {
  type: string;
  payload: Record<string, unknown>;
}) => Promise<boolean>;

export type RegistryFetchBag = Omit<RegistryFetchDeps, "db">;

export interface RegistryRpcOptions {
  method: string;
  params: unknown;
  db: Database;
  /** Absent only on a bespoke harness: every method that fetches then refuses. */
  fetch?: RegistryFetchBag;
  ownerGate?: RegistryOwnerGate;
  /** Test seam: the hard deadline of the signed liveness read (default 10 s). */
  livenessTimeoutMs?: number;
  /** `registry.install` only: where extensions install, and the Vault holding publisher keys. */
  extensionsDir?: string;
  vault?: NimbusVault;
  /** `registry.install` only: what the approval states reach and the file outcome from. */
  evidence?: ExtensionEvidenceDeps;
  /** `registry.install` and `registry.cloneSource`: the trust feed, refreshed best-effort first (spec § 6.2). */
  trustFeed?: FreshenHandle;
  /**
   * `registry.install` only: the composition's continuity table, which connector requirement status
   * binds legacy ids through (the same one `extension.*` gets); absent means the production default.
   */
  continuityTable?: readonly ContinuityEntry[];
  /** Test seam: stands in for `connectorRequirementStatuses`; production never passes it. */
  requirementStatuses?: ConnectorRequirementStatusesFn;
  /** Test seam: where an incomplete install rollback is warned; absent means this module's logger. */
  logger?: Pick<Logger, "warn">;
  /**
   * `registry.cloneSource` only: `<dataDir>/registry-clone-staging`, the one directory the clone
   * writes its hash-checked archive into (the archive never travels over IPC).
   */
  cloneStagingDir?: string;
}

export type Hit = { kind: "hit"; value: unknown };
export type Miss = { kind: "miss" };
