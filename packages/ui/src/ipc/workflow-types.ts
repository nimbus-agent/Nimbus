/** Wire shapes of the workflow methods. */

export interface WorkflowSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly steps_json: string;
  readonly created_at: number;
  readonly updated_at: number;
  readonly schedule?: string | null;
  readonly schedule_tz?: string | null;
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
  readonly dryRun: boolean;
  /** `error` when a step stopped the run; the call itself still succeeds. */
  readonly status?: string;
  readonly stepResults?: ReadonlyArray<{ readonly status: string; readonly error?: string }>;
}
