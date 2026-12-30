/** What a remediation is handed and what it answers with. */
import type { Database } from "bun:sqlite";
import type {
  DryRunKind,
  DryRunPrediction,
} from "../../connectors/connector-writes/dry-run-predict.ts";
import type { ConnectorWriteRow } from "../../connectors/connector-writes/types.ts";
import type { CaptureVet } from "../../engine/before-state-vet.ts";
import type { BeforeOnlyOutcome } from "../../engine/executor.ts";
import type { ActionResult, PlannedAction } from "../../engine/types.ts";
import type { ProposalEvidence, ServiceBindings } from "../proposals.ts";
import type { ProposalsPreviewOf, ProposalsResultOf } from "../proposals-preview.ts";

/** What the engine needs of an executor: one call. Production: the remediation `ToolExecutor`. */
export type ExecutorLike = {
  execute(action: PlannedAction): Promise<ActionResult>;
  /** The row's before-state reads only, never the write (Phase 17 dry run); absent: no dry run. */
  readBeforeOnly?(action: PlannedAction): Promise<BeforeOnlyOutcome>;
};

export type MakeExecutor = (opts: {
  readonly clientId: string;
  /** Told what a reversible row's reader captured, with the action it ran for. */
  readonly onCaptured: (action: PlannedAction, captured: Readonly<Record<string, string>>) => void;
  /** Told when an approval was refused because it did not come from a person. */
  readonly onNonHuman: () => void;
  /** An undo of a conditionally reversible row: may refuse the write from its FRESH capture, before any prompt. */
  readonly vetCapture?: CaptureVet;
  /** Phase 17: build it for a dry run (it may then run `readBeforeOnly`); absent for every real run. */
  readonly dryRun?: boolean;
}) => ExecutorLike;

export type RemediationDeps = {
  readonly db: Database;
  readonly makeExecutor: MakeExecutor;
  /** The record's service configuration, read fresh per call. */
  readonly bindingsFor: (service: string | null) => ServiceBindings | undefined;
  /** Every configured service's declared `depends_on`, read fresh per call. */
  readonly dependsOn: () => ReadonlyMap<string, readonly string[]>;
  readonly now?: () => number;
  /**
   * Whether an executor can be built now (a demo gateway, or one not yet wired, cannot). Checked right after
   * the advisory switch and before any claim; absent means ready. Listing and the advisory switch need none.
   */
  readonly ready?: () => boolean;
  /** Test seam: the row table (production: the connector write table). */
  readonly rows?: readonly ConnectorWriteRow[];
  /** Test seam: the action id mint. */
  readonly newActionId?: () => string;
};

export type ProposalView = {
  readonly id: string;
  readonly kind: string;
  readonly toolId: string;
  readonly input: unknown;
  readonly evidence: ProposalEvidence | null;
  /** Always null; older apps read the key. */
  readonly confidence: null;
  readonly reversibility: string;
  /** The condition a conditionally reversible row's undo rests on (listings never show plain "reversible" for it). */
  readonly reversibleIf?: string;
  /** The declared reason when irreversible (shown before anything else). */
  readonly irreversibleReason: string | null;
  readonly status: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly actionId: string | null;
  readonly undoStatus: string | null;
  readonly undoable: boolean;
  /** What `--dry-run` can do for this proposal's tool (Phase 17). */
  readonly dryRun: DryRunKind;
};

/** A dry run's result (Phase 17): the live read and the outcome predicted from it. Nothing was run. */
export type DryRunOutcome = {
  readonly proposalId: string;
  readonly toolId: string;
  readonly before: BeforeOnlyOutcome;
  readonly prediction: DryRunPrediction;
  readonly label: string;
};

export type ProposalsResult = ProposalsResultOf<ProposalView>;
export type ProposalsPreviewResult = ProposalsPreviewOf<ProposalView>;
