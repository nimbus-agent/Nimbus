/** Wire shapes of the workflow methods. */

export interface WorkflowSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly steps_json: string;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface WorkflowListResult {
  readonly workflows: ReadonlyArray<WorkflowSummary>;
}

export interface WorkflowRunHistoryEntry {
  readonly id: string;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly durationMs: number | null;
  readonly status: string;
  readonly errorMsg: string | null;
  readonly dryRun: boolean;
  readonly paramsOverrideJson: string | null;
  readonly triggeredBy: string;
}

export interface WorkflowListRunsResult {
  readonly runs: ReadonlyArray<WorkflowRunHistoryEntry>;
}

export interface WorkflowRunParams {
  readonly name: string;
  readonly dryRun: boolean;
  readonly paramsOverride?: Readonly<Record<string, Record<string, unknown>>>;
}

export interface WorkflowSaveResult {
  readonly id: string;
}

export interface WorkflowRunResult {
  readonly ok: boolean;
  readonly dryRun: boolean;
}
