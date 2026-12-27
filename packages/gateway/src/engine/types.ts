import type { BoundWriteCapabilities } from "./bound-write-capabilities.ts";
import type { IncidentLink } from "./incident-link.ts";

/** How a workflow run started, as the gateway derived it (never from params). */
/**
 * How a workflow run started, as the gateway derived it. `schedule` is reserved for the gateway's own
 * scheduler (Phase 10 SA4): nothing produces it yet, so until then a standing rule fires only on
 * an owner-started run.
 */
export type WorkflowTrigger = "schedule" | "owner_cli" | "owner_ui";

/**
 * Where an action came from when the owner's own saved workflow built it (Phase 10 SA2, spec § 5.1).
 * Constructed ONLY in `automation/workflow-write-step.ts` (source-pinned), so no IPC, model, act
 * door, ChatOps, LAN or HTTP path can supply one. The audit row records everything here except
 * `fieldSources`, which only the standing-rule check (`engine/standing-rule-step.ts`, I55) reads.
 */
export type WorkflowProvenance = {
  readonly kind: "owner_workflow";
  readonly workflowId: string;
  /** SHA-256 of the canonical JSON of the steps the run loaded. */
  readonly workflowSha256: string;
  readonly stepIndex: number;
  readonly runId: string;
  readonly trigger: WorkflowTrigger;
  /**
   * Per input field: a constant, the declared query step (by index) and column it came from, or the report
   * step (by index) whose rendered body or subject filled it (Phase 7 slice 4).
   */
  readonly fieldSources: Readonly<
    Record<
      string,
      | "constant"
      | { readonly query: number; readonly column: string }
      | { readonly report: number; readonly part: "body" | "subject" }
    >
  >;
  /**
   * Display and history only (never read by the standing-rule check or the learner): the `when`
   * comparisons that held for a guarded step, at most four, each the flat index of the query step,
   * the operator, the operand and the count observed. Small numbers and fixed words, so the audit
   * row's size cap bounds it.
   */
  readonly guard?: readonly {
    readonly query: number;
    readonly op: string;
    readonly value: number;
    readonly observed: number;
    readonly capped: boolean;
  }[];
};

export type PlannedAction = {
  type: string;
  payload?: Record<string, unknown>;
  /**
   * Set only by the gateway's workflow write step, never from IPC, payload or a door. Top level
   * only: a `payload.provenance` means nothing.
   */
  provenance?: WorkflowProvenance;
  /**
   * Set only by the gateway for an action an outside party proposed: `"model"` (the conversational
   * model, I53) or `"agent"` (an MCP client through the act door, I28). It only ever REMOVES
   * delegation (a delegate never approves it, I20) and standing rules (I55), enables the
   * before-state runner and adds a consent line; whether HITL is required stays decided by `type`
   * alone (I3). Top level only: a `payload.origin` means nothing. Read it only through
   * `isOutsideOrigin` (`engine/outside-origin.ts`).
   */
  origin?: "model" | "agent";
  /**
   * Set only by the gateway beside `origin: "agent"`, from the stored capture row (never from IPC, a
   * payload or a door; top level only, the `provenance` pattern). DISPLAY data for the owner's
   * prompt, in an UNVERIFIED block after the verified preview: it never selects the tool, the
   * credential or the confirm text (I3), and nothing in it reaches the connector call.
   */
  proposer?: AgentProposer;
  /**
   * Set only by the gateway beside `origin: "agent"` for a tool of a user-registered MCP server
   * (AD5a, I42): what the owner's prompt shows about the third-party code. DISPLAY data like
   * `proposer`; it never selects the tool or the key (the dispatcher's exact pairing does), and the
   * audit row projects it to the definition hash alone.
   */
  userMcpCall?: UserMcpCallFacts;
  /**
   * Phase 10 IC4: set only by the gateway for an action it runs on behalf of an assembled incident
   * record (`incident/incident-link-mint.ts`, static D46(e); nothing produces one before IC5). A JOIN
   * KEY for the audit row, the ledger row and `nimbus audit replay`, never authorisation: a linked
   * action is a local-owner action, so it never carries `origin`, `proposer` or `provenance`, is
   * never delegated and never matches a standing rule. Top level only: a `payload.incident` means
   * nothing.
   */
  incident?: IncidentLink;
  /**
   * Phase 10 IC5a (I57 (b)): set only by `incident/remediation.ts` on an action it builds from a stored
   * remediation proposal, always beside `incident`. DISPLAY data for the owner's prompt (`Proposed by: the
   * incident engine` and the reversibility label) and a join key for the audit row; it selects no tool, no
   * credential and no confirm text, and no gate decision reads it. Top level only: a `payload.engineProposal`
   * means nothing.
   */
  engineProposal?: EngineProposal;
  /**
   * Phase 10 IC6 (I57 (c)): set only by `runbook/runbook-run.ts` on an action it builds from a step of an
   * owner-authored runbook, always beside `incident` and never beside `engineProposal`. DISPLAY data for the
   * owner's prompt (`Proposed by: runbook <name>, step N`) and a join key for the audit row; it selects no
   * tool, no credential and no confirm text, and no gate decision reads it. Top level only.
   */
  runbookStep?: RunbookStepRef;
};

/** Which step of which owner-authored runbook an action runs (IC6). `reversibility` is set for an action step only. */
export type RunbookStepRef =
  | { readonly runbook: string; readonly step: number; readonly kind: "read" }
  | {
      readonly runbook: string;
      readonly step: number;
      readonly kind: "action";
      readonly reversibility: "reversible" | "irreversible" | "unknown";
    };

/**
 * What a rollback touches, from the owner's configured `depends_on` only (Phase 17 one-tap rollback): the record's
 * bound service, the deploy's environment and the services that depend on it (at most 20, sorted). DISPLAY data.
 */
export type EngineProposalBlast =
  | {
      readonly service: string | null;
      readonly environment: string | null;
      readonly dependents: readonly string[];
      readonly dependentsTruncated: boolean;
      /** True for an undo: the blast radius as recorded when the action ran, not as derived now. */
      readonly recorded: boolean;
    }
  /** The evidence held a blast radius, but a name in it is not a plain configuration id: shown as such. */
  | { readonly unverified: true; readonly recorded: boolean };

/**
 * What an engine-proposed action's prompt shows: which stored proposal it is, its declared reversibility and
 * (when the builder could derive it) its blast radius.
 */
export type EngineProposal = {
  readonly proposalId: string;
  readonly reversibility: "reversible" | "irreversible" | "unknown";
  readonly blast?: EngineProposalBlast;
};

/**
 * The facts about a user MCP server and tool the approval prompt shows (AD5a, D-6), read by the
 * agent door at the call. `approval` is null only for facts no producer builds any more (the
 * deprecation window ended in AD3b, and a null one is refused); `description` is the text of the listing entry whose hash was just compared with the
 * owner's approval, so the text shown is the text that was hashed. Every string is the server's or
 * the owner's and is escaped by the renderer; none reaches the connector call.
 */
export type UserMcpCallFacts = {
  readonly serviceId: string;
  readonly tool: string;
  readonly registeredAt: number;
  readonly readPaths: readonly string[];
  readonly netHosts: readonly string[];
  readonly networkNote?: string;
  /** Always empty until AD5b (write grants); rendered so AD5b fills it without touching the prompt. */
  readonly writePaths: readonly string[];
  readonly approval: {
    readonly approvedAt: number;
    readonly definitionSha256: string;
    readonly description: string;
  } | null;
};

/** An outside agent's proposal as the owner's prompt shows it (Phase 28 AD1). Every field is UNVERIFIED. */
export type AgentProposer = {
  door: "agent";
  /** The capture row the proposal waits in (`cap_...`). */
  captureId: string;
  /** The client's declared name, or null. */
  label: string | null;
  /**
   * Where the label came from: the client's declared name, or the `--agent` value of the agent's
   * server entry. Both are what the connecting process says; neither is verified.
   */
  labelSource: "declared" | "kit";
  /** The agent's own one-line summary of what it wants. */
  summary: string;
  createdAt: number;
  expiresAt: number;
};

export type ActionResult =
  | { status: "ok"; result: unknown }
  | { status: "rejected"; reason: string };

/**
 * A type-to-confirm request (Phase 9.7 D0a): the owner approves a Wave 4 write only by typing
 * `confirmText` exactly. `prompt` already ends with the fixed line telling them what to type.
 */
export interface ConfirmedApprovalRequest {
  prompt: string;
  details?: Record<string, unknown> | undefined;
  actionType?: string | undefined;
  confirmText: string;
}

/**
 * Where an approval answer came from (Phase 10 SA1, spec § 6.1). Client-reported for the owner's
 * prompt: `human` (a person answered), `auto` (`--yes`), `script` (a scripted consent); `unknown`
 * is an older client that sent none; `delegate` and `remote` are set by the gateway for a delegated
 * and a ChatOps answer; `none` is a decision no prompt was shown for.
 */
export type AnswerSource = "human" | "auto" | "script" | "unknown" | "delegate" | "remote" | "none";

/** The answer sources an IPC consent reply may carry (the client-reported subset). */
export const REPORTED_ANSWER_SOURCES = ["human", "auto", "script"] as const;

/** What the approval phase decided: an owner/delegate answer, or (reserved for I55) a standing rule. */
export type ApprovalOutcome =
  | { kind: "approved"; answerSource: AnswerSource }
  | { kind: "rejected"; reason: string; answerSource: AnswerSource }
  | { kind: "standing_approved"; ruleId: string; fireId: string };

/** The owner's answer to a {@link ConfirmedApprovalRequest}: the decision and what they typed. */
export interface ConfirmedApprovalResult {
  approved: boolean;
  typed: string;
  answerSource: AnswerSource;
}

/** The owner's answer to a plain approval request. */
export interface ApprovalAnswer {
  approved: boolean;
  answerSource: AnswerSource;
}

export interface ConsentChannel {
  requestApproval(
    prompt: string,
    details?: Record<string, unknown>,
    actionType?: string,
  ): Promise<ApprovalAnswer>;
  /**
   * Collects a typed confirmation. A channel without it cannot approve a Wave 4 write: the
   * executor denies it (`confirm: unsupported_channel`) and never falls back to
   * `requestApproval`. The channel only carries the text; the comparison with `confirmText` is
   * the executor's alone (static D41).
   */
  requestConfirmedApproval?(req: ConfirmedApprovalRequest): Promise<ConfirmedApprovalResult>;
}

export interface AuditSink {
  recordAudit(entry: {
    actionType: string;
    hitlStatus: "approved" | "rejected" | "not_required" | "standing_approved";
    actionJson: string;
    timestamp: number;
    sessionId?: string;
    // A sink that can name the row it appended returns its `audit_log.id`; one that cannot returns
    // nothing, and a caller that needs the id (the standing-rule owner approval) then fails closed.
    // biome-ignore lint/suspicious/noConfusingVoidType: a sink with nothing to report (a `void` fake) stays assignable
  }): number | void;
}

export interface ConnectorDispatcher {
  dispatch(action: PlannedAction): Promise<unknown>;
  /**
   * Resolves once the connector that `action` needs is running (all of them without one), which
   * `dispatch` otherwise waits for itself. Calls no tool.
   */
  ready?(action?: PlannedAction): Promise<void>;
  /**
   * D2 (I54): the runtime capabilities of a bound IaC row (its settle step and its preflight).
   * Optional and read-only; set only by the production dispatcher built in `connectors/registry.ts`
   * (a test dispatcher sets its own). The gate reaches it ONLY from its preflight and prepare
   * phases, and a bound row whose tag needs it is refused when it is absent.
   */
  readonly boundWriteCapabilities?: BoundWriteCapabilities;
}
