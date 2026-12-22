/** What a run approval is handed and what it returns. */

import type { Database } from "bun:sqlite";
import type { ContinuityEntry } from "./continuity/continuity-table.ts";
import type { ReachRunner } from "./extension-reach.ts";
import type { ExtensionRunGrantEnv, ResolvedRunGrants } from "./extension-run-grants.ts";
/** The owner's HITL gate as the executor runs it: `true` only for "proceed". */
export type ExtensionRunGate = (action: {
  type: string;
  payload: Record<string, unknown>;
}) => Promise<boolean>;

/**
 * What the run approval states about this machine: the sandbox's live posture (absent means the
 * prompt says so, never that nothing is limited) and the home folder a broad path grant is judged
 * against.
 */
export type RunConsentEvidence = { readonly sandbox?: ReachRunner; readonly homeDir: string };

export interface ApproveExtensionRunDeps {
  readonly db: Database;
  readonly env: ExtensionRunGrantEnv;
  readonly gate: ExtensionRunGate;
  /** `[extensions] runtime` (and not demo-rooted). `false` refuses before anything is resolved. */
  readonly runtimeEnabled: boolean;
  readonly now: () => number;
  /**
   * `nimbus extension approve --model`: offer this extension's tools to the engine agent (I42).
   * Absent means false. Every approval states the whole grant, so approving without it turns model
   * access off.
   */
  readonly modelAccess?: boolean;
  /**
   * `nimbus extension approve --network <list|none>` (I52): grant only these of the network entries
   * the manifest declares (`[]` is no network). Each must name a declared entry
   * (`narrowNetwork`); anything else refuses before the prompt. The prompt shows the narrowed list
   * beside everything declared, and the grant stores the narrowed list. Absent means everything
   * declared: every approval states the whole grant, so approving without it undoes a narrowing.
   * The migration path never narrows (its deps type omits this, and `approveRun` refuses it).
   */
  readonly network?: readonly string[];
  /**
   * The continuity table a legacy connector id binds through (`findContinuityBinding`). Absent means
   * the production `CONTINUITY_TABLE`; tests inject a fixture entry.
   */
  readonly continuityTable?: readonly ContinuityEntry[];
  /** The sandbox runner and home folder the prompt describes; absent means no runner is known. */
  readonly evidence?: RunConsentEvidence;
}

export interface ApproveExtensionRunResult {
  readonly id: string;
  readonly serviceId: string;
  readonly version: string;
  readonly treeDigest: string;
  readonly grants: ResolvedRunGrants;
  readonly modelAccess: boolean;
  readonly changed: boolean;
}
