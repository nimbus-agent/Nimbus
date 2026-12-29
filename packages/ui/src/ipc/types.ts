export type { AuditEntry, AuditExportRow, AuditSummary, AuditVerifyResult } from "./audit-types.ts";
export type {
  CaptureDetail,
  CaptureKind,
  CaptureList,
  CaptureState,
  CaptureSummary,
} from "./capture-types.ts";
export type {
  CatalogAgent,
  CatalogListResult,
  CatalogParam,
  CatalogParamKind,
  FleetBriefRow,
  FleetBriefsResult,
  FleetShowResult,
  PackListResult,
} from "./catalog-types.ts";
export type {
  ConnectorConfigChangedPayload,
  ConnectorConfigPatch,
  ConnectorHealth,
  ConnectorStatus,
  ConnectorSummary,
  DiagSnapshot,
  DiagVersionResult,
} from "./connector-types.ts";
export {
  GatewayOfflineError,
  JsonRpcError,
  type JsonRpcErrorPayload,
  MethodNotAllowedError,
} from "./errors.ts";
export type {
  IncidentCascade,
  IncidentCascadeGroup,
  IncidentFinding,
  IncidentFindingsResult,
  IncidentGetResult,
  IncidentListResult,
  IncidentProposal,
  IncidentProposalsResult,
  IncidentSummary,
  IncidentTimelineEvent,
  IncidentTimelineResult,
} from "./incident-types.ts";
export type {
  LlmAvailabilityResult,
  LlmListModelsResult,
  LlmModelInfo,
  LlmModelLoadFailedPayload,
  LlmModelLoadPayload,
  LlmPullProgressPayload,
  LlmPullStartedResult,
  LlmPullTerminalPayload,
} from "./llm-model-types.ts";
export type {
  PushedBriefDetail,
  PushedBriefGet,
  PushedBriefList,
  PushedBriefProposal,
  PushedBriefSummary,
  PushSinkOutcome,
} from "./oncall-types.ts";
export type {
  ExtensionListResult,
  ExtensionSummary,
  RegistryAccess,
  RegistryEvidenceLine,
  RegistryInfoResult,
  RegistryInfoVersion,
  RegistryListEntry,
  RegistryListResult,
  RegistryQuality,
  RegistrySearchHit,
  RegistrySearchResult,
  RegistryVerifiedPublisher,
} from "./registry-types.ts";
export type {
  ProfileListResult,
  ProfileSummary,
  TelemetryPreviewPayload,
  TelemetryStatus,
  TelemetryStatusDisabled,
  TelemetryStatusEnabled,
} from "./settings-types.ts";
export type {
  CandidateRelation,
  GraphRelationKind,
  WatcherCandidateRelationsResult,
  WatcherCreateParams,
  WatcherCreateResult,
  WatcherHistoryEntry,
  WatcherListHistoryResult,
  WatcherListResult,
  WatcherSummary,
  WatcherValidateConditionResult,
} from "./watcher-types.ts";
export type {
  WorkflowListResult,
  WorkflowListRunsResult,
  WorkflowRunHistoryEntry,
  WorkflowRunParams,
  WorkflowRunResult,
  WorkflowSaveResult,
  WorkflowSummary,
} from "./workflow-types.ts";

export type ConnectionState = "initializing" | "connecting" | "connected" | "disconnected";

export interface JsonRpcNotification {
  readonly method: string;
  readonly params: unknown;
}

export interface IndexMetrics {
  totalItems: number;
  embeddingCoveragePercent: number;
  queryLatencyP95Ms: number;
  indexSizeBytes: number;
}

export interface HitlRequest {
  requestId: string;
  prompt: string;
  details?: Record<string, unknown>;
  /** The gateway HITL action type (data.delete, extension.migrate, ...). Absent from an older gateway. */
  actionType?: string;
  /** Wave 4 connector write: the exact text the owner must type to approve. Absent otherwise. */
  confirmText?: string;
  receivedAtMs: number;
}

export type {
  DataDeletePreflight,
  DataDeleteResult,
  DataExportProgressPayload,
  DataExportResult,
  DataImportCompletedPayload,
  DataImportProgressPayload,
  DataImportResult,
  DataImportVersionIncompatibleData,
  DeletePreflightResult,
  ExportPreflightResult,
  ImportPick,
} from "./data-types";
export type { LlmTaskType, RouterDecision, RouterStatusResult } from "./llm-router-types";
