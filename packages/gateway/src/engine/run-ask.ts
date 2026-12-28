import type { PointInTimeFacts } from "../index/item-history-at.ts";
import { throwIfAskStopped } from "../llm/ask-stopped.ts";
import { createStandingRuleDeps } from "../standing/standing-rule-capability.ts";
import { agentRequestContext, getAgentRequestSessionId } from "./agent-request-context.ts";
import { createBeforeStateRunner } from "./before-state.ts";
import { vettedBeforeStateRunner } from "./before-state-vet.ts";
import { COMPUTER_USE_TURN_REFUSALS, ComputerUseTurnError } from "./computer-use-turn-error.ts";
import {
  bindConsentChannel,
  type ExecutorDelegationDep,
  NO_POLICY_OVERLAY,
  ToolExecutor,
  type ToolExecutorExtras,
} from "./executor.ts";
import { GatewayAgentUnavailableError } from "./gateway-agent-error.ts";
import { createOwnerOnlyAsk } from "./owner-only-approval.ts";
import { planFromIntent } from "./planner.ts";
import {
  classifierExplain,
  classifyIntentForAskWithLocalFallback,
  offeredIntent,
} from "./run-ask/classify.ts";
import {
  conversationalAgentParams,
  noteConversationalOutcome,
  retrieveForTurn,
} from "./run-ask/conversational.ts";
import type { RunAskResult } from "./run-ask/empty-index.ts";
import { countIndexedItems, emptyIndexGuidanceIfNeeded } from "./run-ask/empty-index.ts";
import { recallBlockFor, recordEpisodicTurn } from "./run-ask/episodic.ts";
import { describePlan, type ExplainPartial, recordExplainSafely } from "./run-ask/explain.ts";
import { withClassifierFailoverNote } from "./run-ask/failover-note.ts";
import { answerFileSearch, fileSearchOnEmptyIndex, isFileSearch } from "./run-ask/file-search.ts";
import type {
  AgentWriteExecutorParams,
  ExecutorBuildParams,
  IacDriftExecutorParams,
  ModelWriteExecutorParams,
  OwnerPushExecutorParams,
  RemediationExecutorParams,
  RunAskParams,
  SecurityTriageExecutorParams,
  UnattendedWorkflowWriteExecutorParams,
  WorkflowWriteExecutorParams,
} from "./run-ask/param-types.ts";
import {
  canUseConversation,
  demoAwareAskError,
  forcedConversationalReason,
  isDemo,
  recordLatencySafely,
} from "./run-ask/turn-guards.ts";
import { loadRecentConversationHistory, persistConversationTurn } from "./run-ask/turn-helpers.ts";
import { runConversationalAgent } from "./run-conversational-agent.ts";
import type { AuditSink, ConsentChannel } from "./types.ts";

export type { RunAskResult } from "./run-ask/empty-index.ts";
// The split's facade: every name `run-ask.ts` exported before the split is still exported from here.
export { resolveLocalContextItemLimit } from "./run-ask/local-context.ts";
export type {
  AgentWriteExecutorParams,
  ExecutorBuildParams,
  IacDriftExecutorParams,
  ModelWriteExecutorParams,
  OwnerPushExecutorParams,
  RemediationExecutorParams,
  RunAskParams,
  SecurityTriageExecutorParams,
  UnattendedWorkflowWriteExecutorParams,
  WorkflowWriteExecutorParams,
};

/**
 * Put this turn's dispatching executor into the request context when — and only when — the
 * caller decided this is the local owner's turn (`p.offerUserMcpTools === true`). Its presence is
 * the offer signal `engine/agent.ts` reads. Otherwise the slot is cleared, so a store reused by a
 * caller can never carry an earlier turn's executor into a non-owner one. No store (a bare call
 * outside any `agentRequestContext.run`) means nothing to offer through.
 */
/** Records this turn's instant on the request store (cleared otherwise), so `toolsFor` reads the same fact. */
function markPointInTimeTurn(atMs: number | undefined): void {
  const store = agentRequestContext.getStore();
  if (store === undefined) return;
  if (atMs === undefined) {
    delete store.pointInTimeMs;
  } else {
    store.pointInTimeMs = atMs;
  }
}

/** A time-travel turn carries no user-MCP or connector-write executor, whatever a reused store held. */
function withdrawOfferedExecutors(): void {
  const store = agentRequestContext.getStore();
  if (store === undefined) return;
  delete store.userMcpExecutor;
  delete store.connectorWriteExecutor;
  delete store.toolgenModelAsk;
  delete store.computerUse;
}

function offerUserMcpExecutorIfOwner(p: RunAskParams): void {
  const store = agentRequestContext.getStore();
  if (store === undefined) return;
  if (p.offerUserMcpTools === true) {
    store.userMcpExecutor = buildAskExecutor(p);
  } else {
    delete store.userMcpExecutor;
  }
}

/**
 * The same, for the connector-write door: set only when the caller decided this is the local
 * owner's `cli`/`ui` turn (`p.offerConnectorWriteTools === true`) AND the gateway is not
 * demo-rooted (I41); cleared otherwise, so a reused store never carries it into another turn.
 */
function offerConnectorWriteExecutorIfOwner(p: RunAskParams): void {
  const store = agentRequestContext.getStore();
  if (store === undefined) return;
  if (p.offerConnectorWriteTools === true && !isDemo(p)) {
    store.connectorWriteExecutor = buildModelWriteExecutor(p);
    // I60: the same decision offers the owner's saved generated tools, each call behind a person's
    // approval on THIS connection (no delegation, a non-human answer is a decline).
    store.toolgenModelAsk = createOwnerOnlyAsk({
      consent: bindConsentChannel(p.consentCoordinator, p.clientId),
      audit: p.localIndex,
      policyHitl: p.policyHitl,
    });
  } else {
    delete store.connectorWriteExecutor;
    delete store.toolgenModelAsk;
  }
}

/**
 * Bind the computer-use session the owner named to this turn (I35, OR-MCU-1) when, and only when,
 * the caller decided this is the local owner's `cli` turn (`p.offerComputerUse === true`), the
 * gateway is not demo-rooted, and the platform resolves the id to an OPEN session; cleared
 * otherwise, so a reused store never carries an earlier turn's binding.
 */
function bindComputerUseIfOwner(p: RunAskParams): void {
  const store = agentRequestContext.getStore();
  if (store === undefined) return;
  delete store.computerUse;
  if (p.computerSessionId === undefined) return;
  // A turn that NAMED a session drives it or fails explicitly: never a silent answer without it.
  if (p.offerComputerUse !== true) {
    throw new ComputerUseTurnError(COMPUTER_USE_TURN_REFUSALS.notTerminal);
  }
  if (isDemo(p)) throw new ComputerUseTurnError(COMPUTER_USE_TURN_REFUSALS.demo);
  const binding = p.computerUseFor?.(p.computerSessionId);
  if (binding === undefined) throw new ComputerUseTurnError(COMPUTER_USE_TURN_REFUSALS.notOpen);
  // The local router answers with no tools at all, so a bound session would silently do nothing.
  if (
    p.conversationalAgent === undefined ||
    p.llmRouter?.prefersLocal() === true ||
    p.llmRouter?.enforcesAirGap() === true
  ) {
    throw new ComputerUseTurnError(COMPUTER_USE_TURN_REFUSALS.noAgent);
  }
  store.computerUse = binding;
}

/**
 * The conversational answer path: prior turns + optional indexed context → the agent/router, then
 * persist the turn. One function for the classifier's verdict and `--devil`, so they cannot drift.
 */
async function answerConversationally(
  p: RunAskParams,
  partial: ExplainPartial,
): Promise<RunAskResult> {
  throwIfAskStopped(p.signal);
  const atMs = p.pointInTimeMs;
  markPointInTimeTurn(atMs);
  if (atMs === undefined) {
    offerUserMcpExecutorIfOwner(p);
    offerConnectorWriteExecutorIfOwner(p);
    bindComputerUseIfOwner(p);
  } else {
    // A time-travel turn is never offered a write or a live read (plan deviation 14).
    withdrawOfferedExecutors();
  }
  const sessionId = getAgentRequestSessionId();
  // A time-travel turn neither reads nor writes session history (an earlier reply may describe events after T).
  const priorTurns =
    atMs === undefined ? await loadRecentConversationHistory(p.sessionMemoryStore, sessionId) : [];
  partial.stage = "retrieval";
  const memoryBlock = await recallBlockFor(p, atMs);
  const searchedFacts: PointInTimeFacts[] = [];
  const retrieved = await retrieveForTurn(p, atMs, searchedFacts, partial);

  partial.stage = "model";
  const result = await runConversationalAgent(
    conversationalAgentParams(p, {
      priorTurns,
      ...retrieved,
      memoryBlock,
      atMs,
      searchedFacts,
    }),
  );
  noteConversationalOutcome(partial, result, retrieved.localContext);
  let saved: { turnSaved?: true } = {};
  if (atMs === undefined) {
    saved = await persistConversationTurn(p, sessionId, result.storedReply);
    recordEpisodicTurn(p, sessionId, result.storedReply);
  }
  return {
    ...saved,
    reply: result.reply,
    ...(result.modelMeta === undefined ? {} : { modelMeta: result.modelMeta }),
    // Echoed so a client can tell a gateway that honoured `at` from an older one that ignored it.
    ...(atMs === undefined ? {} : { asOfMs: atMs }),
  };
}

function shouldAnswerFromLocalIndexedContext(p: RunAskParams): boolean {
  return (
    p.llmRouter?.prefersLocal() === true &&
    /\b(local indexed|indexed nimbus|nimbus github context|indexed github context)\b/i.test(p.input)
  );
}
/**
 * The ONE place an ask turn builds its dispatching `ToolExecutor`, which the user-MCP agent tools
 * use on an owner turn. Consent is bound to THIS turn's client, so an I42 prompt reaches the session
 * that asked. Delegation (I20) is passed; the executor never consults it for a user-MCP type (I42).
 */
function buildAskExecutor(p: RunAskParams): ToolExecutor {
  return newTurnExecutor(p, p.delegation);
}

/**
 * The one place a turn constructs its `ToolExecutor`. Only `delegation` and `beforeState` vary
 * between the ask executor (`p.delegation`, no runner) and the connector-write door's (`undefined`,
 * the before-state runner); consent, audit, dispatcher, egress, policy and preview credential are
 * the same arguments for both, so they cannot drift.
 */
function newTurnExecutor(
  p: ExecutorBuildParams,
  delegation: ExecutorDelegationDep | undefined,
  extras: ToolExecutorExtras = {},
): ToolExecutor {
  return newExecutorOnChannel(
    p,
    bindConsentChannel(p.consentCoordinator, p.clientId),
    delegation,
    extras,
    p.localIndex,
  );
}

/** The shared construction behind every executor here: the same arguments, on the consent channel named. */
export function newExecutorOnChannel(
  p: Omit<ExecutorBuildParams, "clientId" | "consentCoordinator" | "localIndex">,
  consent: ConsentChannel,
  delegation: ExecutorDelegationDep | undefined,
  extras: ToolExecutorExtras,
  audit: AuditSink,
): ToolExecutor {
  // I29: every real connector dispatch routes through this executor, so it carries the egress sink
  // (append-before-dispatch); `p.egressSink` is REQUIRED, with no silent no-op fallback.
  return new ToolExecutor(
    consent,
    audit,
    p.dispatcher,
    delegation,
    p.egressSink,
    p.policyHitl ?? NO_POLICY_OVERLAY,
    p.previewCredentialFor,
    // I15 (AD5b): EVERY executor carries the user-MCP write-grant reader.
    p.userMcpWriteGrants === undefined
      ? extras
      : { ...extras, userMcpWriteGrants: p.userMcpWriteGrants },
  );
}

/**
 * The connector-write door's executor: {@link buildAskExecutor}'s shape with NO delegation (I20),
 * so a model-requested write is only ever approved by the local owner — the first of two layers;
 * the second is the `origin: "model"` every door action carries. It and the MCP act door's
 * ({@link buildAgentWriteExecutor}), the workflow write, remediation and security triage executors
 * are the only ones that carry the before-state runner (D40(b)'s four carriers), so only their
 * prompts read a write's current state. It is a one-line call of the shared door maker.
 */
export function buildModelWriteExecutor(p: ModelWriteExecutorParams): ToolExecutor {
  return newDoorExecutor(p, bindConsentChannel(p.consentCoordinator, p.clientId), p.localIndex);
}

/**
 * The MCP act door's executor (static D39(e)): the SAME door maker as {@link buildModelWriteExecutor}
 * (no delegation, the before-state runner), so the two doors cannot drift. The action it runs
 * carries `origin: "agent"` and the gateway-set proposer (`ipc/capture-rpc.ts`).
 *
 * The census in `i55-standing-rule.test.ts` (I55, "the model door and the ask turn have no
 * standing rules") slices this file by function ORDER, from `buildModelWriteExecutor` to
 * `buildWorkflowWriteExecutor`: keep both where they are, with these builders between them.
 */
export function buildAgentWriteExecutor(p: AgentWriteExecutorParams): ToolExecutor {
  return newDoorExecutor(p, bindConsentChannel(p.consentCoordinator, p.clientId), p.audit);
}

/**
 * The owner's own push executor (Phase 10 IC7a, D-IC-3): NOT a door. No delegation (I20), EMPTY extras (no
 * before-state runner, no standing rules, never unattended), on THIS connection's consent channel, so
 * the owner's `nimbus incident postmortem --push` is asked at the terminal that ran it and nobody else can
 * answer. The action it runs carries no `origin`, no `proposer`, no `provenance` and the incident link.
 * Its callers are `ipc/postmortem-rpc.ts` (IC7a, the post-mortem push) and `ipc/incident-update-rpc.ts`
 * (IC9b, the owner's incident update post) (static D39(e)). It sits between the two door builders and
 * `buildWorkflowWriteExecutor` so the I55 census slice covers it: it can never carry a standing rule.
 */
export function buildOwnerPushExecutor(p: OwnerPushExecutorParams): ToolExecutor {
  return newExecutorOnChannel(
    p,
    bindConsentChannel(p.consentCoordinator, p.clientId),
    undefined,
    {},
    p.audit,
  );
}

/**
 * The ONE place a connector-write door executor is made (static D40(b)): no delegation (I20) and
 * the before-state runner, with NO `readsEveryOrigin` (it reads for an outside origin only) and NO
 * standing-rule dependencies (I55). The model door and the MCP act door are one-line calls of it.
 */
function newDoorExecutor(
  p: Omit<ExecutorBuildParams, "clientId" | "consentCoordinator" | "localIndex"> &
    Pick<RunAskParams, "beforeStateRows" | "getTribalKbConfig">,
  consent: ConsentChannel,
  audit: AuditSink,
): ToolExecutor {
  return newExecutorOnChannel(
    p,
    consent,
    undefined,
    {
      beforeState: createBeforeStateRunner({
        ...(p.beforeStateRows === undefined ? {} : { rows: p.beforeStateRows }),
        // B3 (R11): the KB-child guards read the tribal KB destinations, snapshotted per read.
        guardContext: () => ({ kb: p.getTribalKbConfig() }),
      }),
    },
    audit,
  );
}

/**
 * The owner's security triage executor (static D39(e), D40(b)): consent bound to the CLI client that asked, NO
 * delegation (I20), the before-state runner reading for every origin (a triage carries none) so the prompt shows the
 * prior state and a row's guard runs, NO capture observer (the captures are not stored), and NO standing rules or
 * unattended flag (I55; it sits inside the census span). Called only from `gateway-main.ts`.
 */
export function buildSecurityTriageExecutor(p: SecurityTriageExecutorParams): ToolExecutor {
  return newSecurityTriageExecutor(p, bindConsentChannel(p.consentCoordinator, p.clientId));
}

/** The ONE place the triage executor is made; a carrier of the before-state runner (static D40(b)). */
function newSecurityTriageExecutor(
  p: SecurityTriageExecutorParams,
  consent: ConsentChannel,
): ToolExecutor {
  const beforeState = createBeforeStateRunner({
    readsEveryOrigin: true,
    ...(p.beforeStateRows === undefined ? {} : { rows: p.beforeStateRows }),
    guardContext: () => ({ kb: p.getTribalKbConfig() }),
  });
  return newExecutorOnChannel(p, consent, undefined, { beforeState }, p.localIndex);
}

/**
 * The workflow write step's executor (Phase 10 SA2): {@link buildModelWriteExecutor}'s shape for
 * the owner's OWN saved workflow. Consent is bound to the run's client, no delegation (only the
 * owner approves a workflow write, I20), and the before-state runner, so a row's guard runs and the
 * owner sees the current state beside the new values. It is the second (and last) place a
 * before-state runner is built (static D40(b): the door maker's is the other). It offers nothing to the model: the actions come
 * from the owner's stored steps, never from model output. It is also the ONLY executor given the
 * standing-rule check's dependencies (I55, static D44(e)): every other executor has none and so
 * can never approve an action by a rule.
 */
export function buildWorkflowWriteExecutor(p: WorkflowWriteExecutorParams): ToolExecutor {
  return newWorkflowWriteExecutor(p, bindConsentChannel(p.consentCoordinator, p.clientId), false);
}

/**
 * The scheduler's executor (Phase 10 SA4, static D44(d)): the workflow write executor with no one
 * to ask. Its consent channel denies every request without asking anyone (defence in depth: the
 * executor never reaches it, since an `unattended` executor refuses a write no standing rule covers
 * before it would ask), it has no delegation, and it takes no client id and no consent coordinator.
 * Called only from `gateway-main.ts`, which hands the scheduler a factory.
 */
export function buildUnattendedWorkflowWriteExecutor(
  p: UnattendedWorkflowWriteExecutorParams,
): ToolExecutor {
  return newWorkflowWriteExecutor(p, NEVER_ASKED_CONSENT, true);
}

/**
 * The IaC drift check's executor (OR-DRIFT-1, static D42(h)): the ONE executor that may run
 * `checkTerraformDrift`, the read-only plan and show of an approved workdir. Its consent channel denies
 * every request without asking anyone, it has no delegation, before-state runner or standing rules, and
 * no client id. Called only from `gateway-main.ts`, for the drift runner (`iac-drift/drift-runner.ts`).
 */
export function buildIacDriftExecutor(p: IacDriftExecutorParams): ToolExecutor {
  return newExecutorOnChannel(
    p,
    NEVER_ASKED_CONSENT,
    undefined,
    { driftCheck: true },
    p.localIndex,
  );
}

/**
 * The owner's accept-drift executor (OR-S4-ACCEPT-DRIFT, static D42(k)): no delegation, no standing rules, no
 * before-state runner. The caller (`gateway-main.ts`) passes a human-only consent coordinator. Built per call.
 */
export function buildIacAcceptExecutor(p: ExecutorBuildParams): ToolExecutor {
  const consent = bindConsentChannel(p.consentCoordinator, p.clientId);
  return newExecutorOnChannel(p, consent, undefined, {}, p.localIndex);
}

/** A consent channel that is never answered by a person: every request is denied, nobody is asked. */
export const NEVER_ASKED_CONSENT: ConsentChannel = {
  requestApproval: () => Promise.resolve({ approved: false, answerSource: "none" }),
};

/**
 * The ONE place a workflow write executor is made, and so the one `standingRules:` and the one `unattended:` value in
 * this file (static D44(e) and D44(d)): the attended and the unattended builder are one-line calls of it, so they
 * cannot drift on the before-state runner, the standing-rule dependencies or the policy.
 */
function newWorkflowWriteExecutor(
  p: UnattendedWorkflowWriteExecutorParams,
  consent: ConsentChannel,
  unattended: boolean,
): ToolExecutor {
  return newExecutorOnChannel(
    p,
    consent,
    undefined,
    {
      beforeState: createBeforeStateRunner({
        readsEveryOrigin: true,
        ...(p.beforeStateRows === undefined ? {} : { rows: p.beforeStateRows }),
        guardContext: () => ({ kb: p.getTribalKbConfig() }),
      }),
      standingRules: createStandingRuleDeps({
        db: p.localIndex.getDatabase(),
        enforcedPolicy: p.enforcedPolicy,
        getTribalKbConfig: p.getTribalKbConfig,
        ...(p.standingNow === undefined ? {} : { now: p.standingNow }),
      }),
      unattended,
    },
    p.localIndex,
  );
}

/**
 * The incident remediation executor (static D46(c), D40(b)): consent bound to the CLI client that asked, NO
 * delegation (I20), the before-state runner reading for every origin (the action carries none, it is the owner's own)
 * with the capture observer, and NO standing-rule dependencies and no unattended flag (I55: an engine proposal is
 * never approved by a rule). Called only from `gateway-main.ts`.
 */
export function buildRemediationExecutor(p: RemediationExecutorParams): ToolExecutor {
  return newRemediationExecutor(p, bindConsentChannel(p.consentCoordinator, p.clientId));
}

/** The ONE place the remediation executor is made; a carrier of the before-state runner (static D40(b)). */
function newRemediationExecutor(
  p: RemediationExecutorParams,
  consent: ConsentChannel,
): ToolExecutor {
  return newExecutorOnChannel(
    p,
    consent,
    undefined,
    {
      beforeState: vettedBeforeStateRunner(
        (onCaptured) =>
          createBeforeStateRunner({
            readsEveryOrigin: true,
            onCaptured,
            ...(p.beforeStateRows === undefined ? {} : { rows: p.beforeStateRows }),
            guardContext: () => ({ kb: p.getTribalKbConfig() }),
          }),
        p.onCaptured,
        p.vetCapture,
      ),
      // Phase 17 dry run: the only executor that may run `readBeforeOnly` (static D46(c)), only when asked.
      dryRun: p.dryRun === true,
    },
    p.localIndex,
  );
}

function handleReplyPlan(p: RunAskParams, text: string): { reply: string } {
  if (p.stream) {
    p.sendChunk(text);
  }
  return { reply: text };
}

async function runAskInner(p: RunAskParams, partial: ExplainPartial): Promise<RunAskResult> {
  const forcedReason = forcedConversationalReason(p);
  const indexed = countIndexedItems(p.localIndex);
  if (indexed === 0) {
    const eligible = !isDemo(p) && forcedReason === undefined;
    const searched = await fileSearchOnEmptyIndex(p, partial, eligible);
    if (searched !== undefined) return searched;
  }
  const empty = emptyIndexGuidanceIfNeeded(p, isDemo(p), indexed);
  if (empty !== undefined) {
    partial.classifier ??= { called: false, reason: "index is empty" };
    partial.route = { kind: "empty_index" };
    return empty;
  }

  // Devil's advocate (prose) and a point-in-time question (`--at`, never a plan or a live connector
  // read) force the conversational route REGARDLESS of intent, through ONE helper so they cannot
  // drift. The classifier is skipped rather than called and ignored: its verdict cannot change the
  // route and it costs an LLM round-trip.
  if (forcedReason !== undefined) {
    partial.classifier = { called: false, reason: forcedReason };
    if (!canUseConversation(p)) {
      // Forcing the route must not fabricate a path: with no agent and no local router there is
      // nothing to converse with, and the existing no-LLM error is the honest answer.
      throw new GatewayAgentUnavailableError({ reason: "no_api_key" });
    }
    return await answerConversationally(p, partial);
  }

  const classification = await classifyIntentForAskWithLocalFallback(p);
  const { classifierRoute } = classification;
  throwIfAskStopped(p.signal);
  partial.classifier = classifierExplain(classification);
  const classified = offeredIntent(classification.classified, p.offerFileSearch);

  const shouldUseConversational =
    shouldAnswerFromLocalIndexedContext(p) ||
    classified.intent === "unknown" ||
    classified.confidence < 0.6;

  if (canUseConversation(p) && shouldUseConversational) {
    return await answerConversationally(p, partial);
  }

  if (classifierRoute !== undefined) partial.modelRoute = classifierRoute;
  if (!shouldUseConversational && isFileSearch(classified)) {
    const fallback = canUseConversation(p) ? () => answerConversationally(p, partial) : undefined;
    const found = await answerFileSearch(p, partial, classified.entities, fallback);
    return withClassifierFailoverNote(p, classifierRoute, found);
  }
  partial.stage = "model";
  const plan = planFromIntent(classified);
  partial.route = { kind: "plan_dispatch", plan: describePlan(plan) };
  return withClassifierFailoverNote(p, classifierRoute, handleReplyPlan(p, plan.text));
}

export async function runAsk(p: RunAskParams): Promise<RunAskResult> {
  const startedAt = Date.now();
  const partial: ExplainPartial = { stage: "classification" };
  try {
    const out = await runAskInner(p, partial);
    recordExplainSafely(p, partial, startedAt, undefined);
    recordLatencySafely(p, startedAt);
    return out;
  } catch (error) {
    const e = demoAwareAskError(p, error);
    recordExplainSafely(p, partial, startedAt, e);
    recordLatencySafely(p, startedAt);
    throw e;
  }
}

/** Test seam: `buildLocalIndexedContext` is module-private and has no other entry point. */
export { buildLocalIndexedContext as buildLocalIndexedContextForTest } from "./run-ask/local-context.ts";
