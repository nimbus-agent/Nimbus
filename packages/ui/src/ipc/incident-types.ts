/** Wire shapes of `incident.list` / `incident.get` / `incident.timeline` (gateway `ipc/incident-rpc.ts`). Read-only. */
export interface IncidentSummary {
  readonly id: string;
  readonly triggerItemId: string;
  readonly triggerService: string;
  readonly service: string | null;
  readonly title: string;
  readonly severity: string | null;
  readonly status: string;
  readonly openedAtMs: number | null;
  readonly version: number;
  readonly assembledAtMs: number;
  readonly checkedAtMs: number;
}

export interface IncidentCascadeGroup {
  readonly root: string;
  readonly members: ReadonlyArray<{
    readonly recordId: string;
    readonly role?: string;
    readonly title?: string;
    readonly service?: string | null;
  }>;
}

export interface IncidentListResult {
  readonly status: "ok" | "none" | "no_data";
  readonly records: readonly IncidentSummary[];
  readonly sources: ReadonlyArray<{
    readonly service: string;
    readonly connected: boolean;
    readonly lastSyncMs: number | null;
  }>;
  /** Present with `cascade: true`; `null` when the open records could not be read. */
  readonly groups?: readonly IncidentCascadeGroup[] | null;
}

export type IncidentCascade =
  | {
      readonly status: "ok";
      readonly role: string;
      readonly rootRecordId: string;
      readonly truncated: boolean;
      readonly markdown: string;
    }
  | { readonly status: "unavailable" };

export interface IncidentGetResult {
  readonly record: {
    readonly summary: IncidentSummary;
    readonly markdown: string;
    readonly versions: ReadonlyArray<{
      readonly version: number;
      readonly assembledAtMs: number;
      readonly sha256: string;
    }>;
    readonly triggerStillIndexed: boolean;
    /** `null`: the record is in no open group. */
    readonly cascade: IncidentCascade | null;
    /** The deployments that may matter; absent on an older gateway, `null` when the record can have none. */
    readonly candidates?:
      | { readonly status: "ok"; readonly markdown: string }
      | { readonly status: "unavailable" }
      | null;
    /** What belongs to a security threat; only such a record has it. */
    readonly related?: { readonly markdown: string } | null;
  } | null;
  readonly reason?: string;
}

export interface IncidentTimelineEvent {
  readonly atMs: number;
  readonly atBasis: "source" | "observed";
  readonly kind: string;
  readonly source: string;
  readonly itemId: string | null;
  readonly text: string;
  readonly rule: string | null;
}

export interface IncidentTimelineResult {
  readonly recordId: string;
  readonly version: number;
  readonly currentVersion: number;
  readonly events: readonly IncidentTimelineEvent[];
  readonly notes: readonly string[];
}

/** Wire shape of `incident.proposals` (gateway `incident/remediation.ts` `ProposalsResult`, IC5a). Read-only. */
export interface IncidentProposal {
  readonly id: string;
  readonly kind: string;
  readonly toolId: string;
  readonly input: unknown;
  readonly evidence: {
    readonly rule: string;
    readonly items: readonly string[];
    readonly blast: {
      readonly service: string | null;
      readonly environment: string | null;
      readonly dependents: readonly string[];
      readonly dependentsTruncated: boolean;
    };
    readonly confidence: {
      readonly terms: ReadonlyArray<{
        readonly name: string;
        readonly weight: number;
        readonly met: boolean;
      }>;
      readonly total: number;
    } | null;
    readonly dryRun: string;
    readonly target: string;
  } | null;
  readonly confidence: number | null;
  readonly reversibility: string;
  /** The condition a conditionally reversible row's undo rests on (the Unleash toggle); absent otherwise. */
  readonly reversibleIf?: string;
  readonly irreversibleReason: string | null;
  readonly status: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly actionId: string | null;
  readonly undoStatus: string | null;
  readonly undoable: boolean;
}

export interface IncidentProposalsResult {
  readonly recordId: string;
  readonly version: number;
  readonly advisory: boolean;
  readonly proposals: readonly IncidentProposal[];
  readonly unavailable: ReadonlyArray<{
    readonly kind: string;
    readonly code: string;
    readonly reason: string;
    readonly app?: string;
  }>;
}

/** Wire shape of `incident.findings` (gateway `ipc/incident-rpc.ts`, IC8). Read-only. */
export interface IncidentFinding {
  readonly id: string;
  readonly kind: string;
  readonly key: string;
  readonly service: string | null;
  readonly detail: unknown;
  readonly openedAtMs: number;
  readonly lastSeenAtMs: number;
  readonly clearedAtMs: number | null;
}

export interface IncidentFindingsResult {
  readonly findings: readonly IncidentFinding[];
}
