/** Every method the renderer's IPC client offers. */

import type { ApproveOutcome } from "../approve-proposal";
import type {
  AuditEntry,
  AuditExportRow,
  AuditSummary,
  AuditVerifyResult,
  ConnectionState,
  ConnectorConfigPatch,
  ConnectorStatus,
  DataDeleteResult,
  DataExportResult,
  DataImportResult,
  DeletePreflightResult,
  DiagVersionResult,
  ExportPreflightResult,
  ExtensionListResult,
  ImportPick,
  IndexMetrics,
  JsonRpcNotification,
  LlmAvailabilityResult,
  LlmListModelsResult,
  LlmPullStartedResult,
  LlmTaskType,
  ProfileListResult,
  RouterStatusResult,
  TelemetryStatus,
  WatcherCandidateRelationsResult,
  WatcherCreateParams,
  WatcherCreateResult,
  WatcherListHistoryResult,
  WatcherListResult,
  WatcherValidateConditionResult,
  WorkflowListResult,
  WorkflowListRunsResult,
  WorkflowRunParams,
  WorkflowRunResult,
  WorkflowSaveResult,
} from "../types";

export interface NimbusIpcClient {
  call<TResult>(method: string, params?: unknown): Promise<TResult>;
  subscribe(handler: (n: JsonRpcNotification) => void): Promise<() => void>;
  onConnectionState(handler: (s: ConnectionState) => void): Promise<() => void>;
  connectorListStatus(): Promise<ConnectorStatus[]>;
  indexMetrics(): Promise<IndexMetrics>;
  auditList(limit?: number): Promise<AuditEntry[]>;
  consentRespond(requestId: string, approved: boolean, typed?: string): Promise<void>;
  profileList(): Promise<ProfileListResult>;
  profileCreate(name: string): Promise<{ name: string }>;
  profileSwitch(name: string): Promise<{ active: string }>;
  profileDelete(name: string): Promise<{ deleted: string }>;
  telemetryGetStatus(): Promise<TelemetryStatus>;
  telemetrySetEnabled(enabled: boolean): Promise<{ enabled: boolean }>;
  connectorSetConfig(
    service: string,
    patch: ConnectorConfigPatch,
  ): Promise<{
    service: string;
    intervalMs: number | null;
    depth: "metadata_only" | "summary" | "full" | null;
    enabled: boolean | null;
  }>;
  llmListModels(): Promise<LlmListModelsResult>;
  llmGetStatus(): Promise<LlmAvailabilityResult>;
  llmGetRouterStatus(): Promise<RouterStatusResult>;
  llmPullModel(provider: "ollama" | "llamacpp", modelName: string): Promise<LlmPullStartedResult>;
  llmCancelPull(pullId: string): Promise<{ cancelled: boolean }>;
  /** `isLoaded: false`: still loading; `llm.modelLoaded` or `llm.modelLoadFailed` tells the end. */
  llmLoadModel(provider: "ollama" | "llamacpp", modelName: string): Promise<{ isLoaded: boolean }>;
  llmUnloadModel(provider: "ollama" | "llamacpp", modelName: string): Promise<{ isLoaded: false }>;
  llmSetDefault(
    taskType: LlmTaskType,
    provider: "ollama" | "llamacpp" | "remote",
    modelName: string,
  ): Promise<{ taskType: LlmTaskType; provider: string; modelName: string }>;
  auditGetSummary(): Promise<AuditSummary>;
  auditVerify(full?: boolean): Promise<AuditVerifyResult>;
  auditExport(): Promise<ReadonlyArray<AuditExportRow>>;
  diagGetVersion(): Promise<DiagVersionResult>;
  dataGetExportPreflight(): Promise<ExportPreflightResult>;
  dataGetDeletePreflight(args: { service: string }): Promise<DeletePreflightResult>;
  dataExport(args: {
    output: string;
    passphrase: string;
    includeIndex: boolean;
  }): Promise<DataExportResult>;
  /**
   * Asks the shell to approve a proposal. Only the id is passed: the shell reads the proposal
   * itself, shows it in the system's own dialogs, and is the only sender of `approvals.approve` (I7).
   */
  approveProposal(id: string): Promise<ApproveOutcome>;
  /** The shell's native open dialog (S4-F6): a token for the chosen backup and its name, or null. */
  pickImportBundle(): Promise<ImportPick | null>;
  /** Imports the backup a pick's token names, through the shell's `data_import_run`. */
  dataImport(args: {
    token: string;
    passphrase?: string;
    recoverySeed?: string;
  }): Promise<DataImportResult>;
  dataDelete(args: { service: string; dryRun: false }): Promise<DataDeleteResult>;
  watcherList(): Promise<WatcherListResult>;
  watcherCreate(params: WatcherCreateParams): Promise<WatcherCreateResult>;
  watcherDelete(id: string): Promise<{ ok: boolean }>;
  watcherPause(id: string): Promise<{ ok: boolean }>;
  watcherResume(id: string): Promise<{ ok: boolean }>;
  watcherListCandidateRelations(): Promise<WatcherCandidateRelationsResult>;
  /** How many items of the condition's type, changed after `sinceMs`, the predicate matches. */
  watcherValidateCondition(params: {
    graphPredicateJson: string;
    conditionType: string;
    sinceMs: number;
  }): Promise<WatcherValidateConditionResult>;
  watcherListHistory(watcherId: string, limit: number): Promise<WatcherListHistoryResult>;
  extensionList(): Promise<ExtensionListResult>;
  extensionEnable(id: string): Promise<{ ok: boolean }>;
  extensionDisable(id: string): Promise<{ ok: boolean }>;
  extensionRemove(id: string): Promise<{ ok: boolean; orphanedDependencies?: string[] }>;
  workflowList(): Promise<WorkflowListResult>;
  workflowListRuns(workflowName: string, limit: number): Promise<WorkflowListRunsResult>;
  workflowSave(params: {
    name: string;
    description?: string;
    stepsJson: string;
    schedule?: string;
    scheduleTz?: string;
  }): Promise<WorkflowSaveResult>;
  workflowDelete(name: string): Promise<{ ok: boolean }>;
  workflowRun(params: WorkflowRunParams): Promise<WorkflowRunResult>;
}
