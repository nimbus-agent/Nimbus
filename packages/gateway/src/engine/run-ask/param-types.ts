/**
 * What an ask turn and each executor of `engine/run-ask.ts` is built from. Declarations only: no executable
 * statement belongs here, because the coverage floor exempts the file by its name (`*-types.ts`).
 */

import type { Agent } from "@mastra/core/agent";
import type {
  ConnectorWriteRow,
  PreviewCredentialResolver,
  TribalKbConfig,
} from "../../connectors/connector-writes/types.ts";
import type { EgressSink } from "../../egress/egress-ledger.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import type { ConsentCoordinator } from "../../ipc/consent.ts";
import type { LlmRouter } from "../../llm/router.ts";
import type { SessionMemoryStore } from "../../memory/session-memory-store.ts";
import type { PlatformPaths } from "../../platform/paths.ts";
import type { EnforcedPolicy } from "../../policy/policy-gate.ts";
import type { AgentLatencyRecorder } from "../../telemetry/agent-latency.ts";
import type { EngineAgentName } from "../agent-choice.ts";
import type { ComputerUseBinding } from "../agent-request-context.ts";
import type { AskExplainRecorder } from "../ask-explain-recorder.ts";
import type { BeforeStateRunnerOptions } from "../before-state.ts";
import type { CaptureVet } from "../before-state-vet.ts";
import type { ExecutorDelegationDep, ExecutorPolicyDep } from "../executor.ts";
import type { ClassifiedIntent } from "../router.ts";
import type { NotifyGasLimit } from "../step-budget.ts";
import type { AuditSink, ConnectorDispatcher } from "../types.ts";

/** The arguments every turn executor is built from; `RunAskParams` carries them all. */
export type ExecutorBuildParams = Pick<
  RunAskParams,
  | "clientId"
  | "consentCoordinator"
  | "localIndex"
  | "dispatcher"
  | "egressSink"
  | "policyHitl"
  | "previewCredentialFor"
  | "userMcpWriteGrants"
>;

export type RunAskParams = {
  input: string;
  stream: boolean;
  clientId: string;
  paths: PlatformPaths;
  consentCoordinator: ConsentCoordinator;
  localIndex: LocalIndex;
  dispatcher: ConnectorDispatcher;
  /**
   * I29 egress ledger: appends one row before every connector dispatch. This is the agent-action
   * path (`nimbus ask` / `agent.invoke` / the ChatOps read path) — the most dispatch-capable path
   * in the product, and the one `nimbus prove` itself exercises. The sink is therefore REQUIRED —
   * production wires a real one (`makeEgressSink(db)`, see `index.ts`); a caller that genuinely
   * wants no ledger (e.g. a test exercising a gate-only path) must pass `NULL_EGRESS_SINK`
   * explicitly so that choice is visible at the call site instead of silently defaulted.
   */
  egressSink: EgressSink;
  sendChunk: (text: string) => void;
  /** Aborted when the owner stops the answer: no further step runs and the turn is not saved. */
  signal?: AbortSignal;
  conversationalAgent?: Agent;
  /** The engine agent `conversationalAgent` is; the local router answers as it too (engine/agent-choice.ts). */
  agentName?: EngineAgentName;
  llmRouter?: LlmRouter;
  /**
   * Devil's-advocate mode (`nimbus ask --devil`). Forces the conversational route — the mode
   * argues in prose, and plan dispatch has nothing to argue with — and threads the directive
   * through to `runConversationalAgent`. See `engine/devil-advocate.ts`.
   */
  devil?: boolean;
  /**
   * `nimbus ask --at`: answer as the index stood at this instant (Phase 10 IC1). Forces the conversational
   * route (the classifier and plan dispatch are skipped, as `--devil` does), withdraws every live read and
   * write from the turn, and appends the deterministic as-of block. Parsed and bounds-checked at the IPC
   * entry (`dispatchAgentInvoke`); never read from the model.
   */
  pointInTimeMs?: number;
  sessionMemoryStore?: SessionMemoryStore;
  classify?: (input: string) => Promise<ClassifiedIntent>;
  // Owner-side delegated HITL (Slice 2, I20). When present, the executor gate routes a HITL action's
  // approval to an active in-scope delegate over federation before falling back to the local prompt.
  delegation?: ExecutorDelegationDep;
  // I22 — the tighten-only HITL overlay from a signature-verified org policy. Absent means
  // "frozen set only". This is the path agent-PLANNED actions take, so it is the one an org's
  // `[policy.hitl] require` list most needs to reach.
  policyHitl?: ExecutorPolicyDep;
  /** Names the credential kind in a connector write's consent preview (config-derived). */
  previewCredentialFor?: PreviewCredentialResolver;
  /**
   * I15 (AD5b): what a registered user MCP server may write, for the prompt of a call to it. An
   * executor built without it refuses every `mcp_*` call before any prompt (fail closed).
   */
  userMcpWriteGrants?: (serviceId: string) => readonly string[] | undefined;
  /**
   * Test seam ONLY (pinned by the I53 block): the rows the door executor previews and reads with.
   * Production never sets it, so the runner uses the write table.
   */
  beforeStateRows?: readonly ConnectorWriteRow[];
  /**
   * The tribal knowledge-base destinations, read live (B3, R11): the door runner's KB-child guards
   * read them through a frozen per-read snapshot. REQUIRED, so a construction site cannot forget
   * it; ChatOps never offers model writes, so its value there is inert.
   */
  getTribalKbConfig: () => TribalKbConfig | undefined;
  /**
   * `nimbus explain last` (spec §4). Absent means "no recorder wired" — a test double or a
   * gate-only caller that has no use for it — in which case `runAsk` records nothing rather than
   * fabricating a recorder. Recording happens exactly once per call, success or throw (spec
   * §4.2): a caller that only recorded on success would leave `explain last` showing the
   * PREVIOUS successful ask at the moment the user most needs the truth.
   */
  explainRecorder?: AskExplainRecorder;
  /**
   * Telemetry `agent_invocation_latency_p50_ms`/`_p95_ms`: one DURATION per call, recorded at the
   * same two exits as the explain entry (success and throw), so the timed population is exactly
   * the one `nimbus explain last` sees. Only the number is recorded — no question, no client id.
   * Absent means nothing is recorded.
   */
  agentLatencyRecorder?: AgentLatencyRecorder;
  /**
   * Offer the owner-registered user-MCP tools (`connector add --mcp --model`, I42) on this turn.
   * Only `=== true` offers: `runAsk` then puts this turn's dispatching executor into the request
   * context, and its PRESENCE is what `engine/agent.ts` reads as the offer signal.
   *
   * An explicit flag decided by the CALLER, never a kind lookup in here: the IPC entry decides it
   * from the live session's `ClientKind` (`USER_MCP_OFFER_BY_KIND`), while ChatOps calls `runAsk`
   * with clientId `"chatops"`, which is not a registered kind and would read as `unknown` — i.e.
   * as the local owner — if this function looked it up.
   */
  offerUserMcpTools?: boolean;
  /**
   * Offer the model's connector-write door (Phase 9.7) on this turn. Only `=== true` offers, and
   * never on a demo-rooted gateway: `runAsk` then puts a delegation-free executor into the request
   * context (`connectorWriteExecutor`), whose PRESENCE `engine/agent.ts` reads as the offer signal.
   * Decided by the CALLER from the live session's `ClientKind` (`CONNECTOR_WRITE_OFFER_BY_KIND`,
   * only `cli` / `ui`); ChatOps passes a literal `false`.
   */
  offerConnectorWriteTools?: boolean;
  /**
   * Whether this turn may drive a computer-use session (I35, OR-MCU-1): decided by the CALLER from
   * the live session's `ClientKind` (`COMPUTER_USE_OFFER_BY_KIND`, `cli` only). Only `=== true`
   * offers, never on a demo-rooted gateway and never on a point-in-time turn.
   */
  offerComputerUse?: boolean;
  /**
   * Whether this turn may search the owner's folders by file name. File names are private, so only
   * `=== true` offers: decided by the CALLER from the live session's `ClientKind`
   * (`FILE_SEARCH_OFFER_BY_KIND`); ChatOps passes a literal `false`.
   */
  offerFileSearch?: boolean;
  /** The session the owner named with `nimbus ask --computer <id>`. */
  computerSessionId?: string;
  /**
   * Resolves a session this process holds OPEN to its binding (run deps only; every action prompt
   * goes to the connection that opened it), or `undefined` when it is not open or computer-use is off.
   */
  computerUseFor?: (sessionId: string) => ComputerUseBinding | undefined;
  /**
   * Told when the agent step budget cut this turn short (`engine/step-budget.ts`). Only the IPC
   * entry supplies it, as a UNICAST `agent.gasLimitReached` to the acting session; every other
   * caller (ChatOps, workflow) relies on the deterministic disclosure line in the reply.
   */
  notifyGasLimit?: NotifyGasLimit;
};

/** What the model door builds its executor from: the turn's shared arguments. */
export type ModelWriteExecutorParams = Omit<ExecutorBuildParams, "localIndex"> &
  Pick<RunAskParams, "beforeStateRows" | "getTribalKbConfig"> & {
    /** The audit sink (production: the turn's `LocalIndex`). */
    readonly localIndex: AuditSink;
  };

/**
 * What the MCP act door (Phase 28 AD1) builds its executor from, per accept: the ACCEPTING
 * session's client and consent coordinator, the wiring's dispatcher, egress sink, audit sink and
 * policy, and the KB accessor the guards read. `getTribalKbConfig` is REQUIRED: an absent KB config
 * would let the KB-child guards pass (fail open).
 */
export type AgentWriteExecutorParams = Omit<ExecutorBuildParams, "localIndex"> &
  Pick<RunAskParams, "beforeStateRows" | "getTribalKbConfig"> & {
    readonly audit: AuditSink;
  };

/** What the owner's post-mortem push builds its executor from (Phase 10 IC7a): the shared turn arguments. */
export type OwnerPushExecutorParams = Omit<ExecutorBuildParams, "localIndex"> & {
  readonly audit: AuditSink;
};

/** What the owner's security triage builds its executor from (Phase 12 slice 5): consent already human-only. */
export type SecurityTriageExecutorParams = ExecutorBuildParams &
  Pick<RunAskParams, "beforeStateRows" | "getTribalKbConfig">;

/** What a workflow run needs to build its write executor: the ask turn's shared executor arguments. */
export type WorkflowWriteExecutorParams = ExecutorBuildParams &
  Pick<RunAskParams, "beforeStateRows" | "getTribalKbConfig"> & {
    /** The LIVE enforced policy (I22); absent = standing approvals are locked off (fail closed). */
    readonly enforcedPolicy?: (() => EnforcedPolicy | undefined) | undefined;
    /** Test seam: the I55 check's clock. */
    readonly standingNow?: () => number;
  };

/** What a scheduled run needs: {@link WorkflowWriteExecutorParams} without a client to ask. */
export type UnattendedWorkflowWriteExecutorParams = Omit<
  WorkflowWriteExecutorParams,
  "clientId" | "consentCoordinator"
>;

/** What the IaC drift check's executor is built from: the shared arguments, with no client and no consent. */
export type IacDriftExecutorParams = Omit<ExecutorBuildParams, "clientId" | "consentCoordinator">;

/**
 * What the incident engine's remediation builds its executor from (Phase 10 IC5a, I57 (b)): the shared executor
 * arguments, the before-state rows and KB accessor the guards read, the observer told what a reversible row's reader
 * captured, and an undo's fresh-state vet. `consentCoordinator` is already wrapped to accept a human answer only.
 */
export type RemediationExecutorParams = ExecutorBuildParams &
  Pick<RunAskParams, "beforeStateRows" | "getTribalKbConfig"> & {
    readonly onCaptured: NonNullable<BeforeStateRunnerOptions["onCaptured"]>;
    /** An undo of a conditionally reversible row: its FRESH capture may refuse the write before any prompt. */
    readonly vetCapture?: CaptureVet;
    /** Phase 17: the executor is built for a dry run, so it may run `readBeforeOnly` (static D46(c)). */
    readonly dryRun?: boolean;
  };
