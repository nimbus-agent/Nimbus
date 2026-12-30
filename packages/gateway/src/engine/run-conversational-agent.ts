import type { Agent } from "@mastra/core/agent";
import type { NimbusPersonaToml } from "../config/persona.ts";
import { Config } from "../config.ts";
import type { PointInTimeFacts } from "../index/item-history-at.ts";
import { pointInTimeDisclosure } from "../index/item-history-at.ts";
import { throwIfAskStopped } from "../llm/ask-stopped.ts";
import { failoverNoteForResult } from "../llm/route-failover.ts";
import type { LlmRouter } from "../llm/router.ts";
import type { LlmGenerateResult } from "../llm/types.ts";
import { scrubbedPino } from "../platform/gateway-log-file.ts";
import { type EngineAgentName, localRouterSystemPrompt } from "./agent-choice.ts";
import { drainPointInTimeFacts, forgetGivenItems } from "./agent-request-context.ts";
import { AnswerGuard } from "./answer-guard/answer-guard.ts";
import type { GivenItem } from "./answer-guard/given-items.ts";
import { closingFence } from "./answer-guard/status-line.ts";
import { type ContextTruncation, contextTruncationLine } from "./context-truncation-disclosure.ts";
import {
  buildPromptArg,
  buildPromptText,
  joinContext,
  type PromptArg,
  withPointInTimeInstruction,
} from "./conversation-prompt.ts";
import { applyDevilAdvocate } from "./devil-advocate.ts";
import { answerOrNotice } from "./empty-answer.ts";
import { agentErrorFromCaughtError } from "./gateway-agent-error.ts";
import { drainNegationDisclosures } from "./negation-disclosure.ts";
import {
  isNegationShapedQuestion,
  NEGATION_TOOLS_UNAVAILABLE_LINE,
} from "./negation-shaped-question.ts";
import { applyPersona } from "./persona.ts";
import { combinePointInTimeFacts } from "./point-in-time.ts";
import { sanitizeExternalError } from "./sanitize-external-error.ts";
import {
  detectStepBudgetExhaustion,
  type NotifyGasLimit,
  type StepBudgetExhausted,
  stepBudgetExhaustedLine,
} from "./step-budget.ts";

const conversationalLog = scrubbedPino({
  name: "conversational-agent",
  level: process.env["NIMBUS_LOG_LEVEL"] ?? "info",
});

export type RunConversationalAgentParams = {
  /** The engine agent this turn answers as, for the local router, which has no Mastra `agent`. */
  agentName?: EngineAgentName;
  agent?: Agent;
  llmRouter?: LlmRouter;
  input: string;
  /** What the user wrote, when `input` holds more than that; the links in it stay links. */
  userText?: string;
  stream: boolean;
  sendChunk: (text: string) => void;
  /** Aborted when the owner stops the answer: the model call ends and the turn throws `AskStoppedError`. */
  signal?: AbortSignal;
  priorTurns?: ReadonlyArray<{ role: "user" | "assistant" | "tool"; text: string }>;
  localContext?: string;
  /** The items in `localContext`, for the checks on the answer. */
  localContextItems?: readonly GivenItem[];
  /**
   * The owner's recalled episodic memory (I61): a fixed UNTRUSTED preamble plus the summaries as an I11 tool-output
   * envelope, built by `memory/episodic-memory.ts`. Placed before the local context, never in session history.
   */
  episodicRecall?: string;
  /**
   * What `buildLocalIndexedContext` had to leave out (F14). Present only when the index held more matches than
   * the context budget allowed, and appended to the reply like the negation disclosures — never asked of the model.
   */
  localContextTruncation?: ContextTruncation;
  /** The exact index count for a "how many X" question (F23), appended after the model has run. */
  indexCountLine?: string;
  /** What the gateway says about a question limited to some sources (`run-ask/source-scope.ts`). */
  sourceScopeLine?: string;
  /**
   * Devil's-advocate mode (`nimbus ask --devil`). Injected into the prompt both execution
   * paths share — see `devil-advocate.ts` for why it is not in either system-prompt surface.
   */
  devil?: boolean;
  /**
   * Agent persona (A2). Resolved per-invocation by `runAsk` from the layered config (active profile included) —
   * config, not a per-call flag, which is why it is not on `AgentInvokeContext` the way
   * `devil` is. Undefined and neutral both mean "no directive"; see `engine/persona.ts`.
   */
  persona?: NimbusPersonaToml;
  /** `[personalization] verbosity` as a fixed sentence (`engine/personalization.ts`); empty or absent adds nothing. */
  verbosity?: string;
  /**
   * Told when the Mastra agent's step budget stopped this turn early (`engine/step-budget.ts`).
   * Supplied only by the IPC entry (`agent.invoke`), which turns it into a UNICAST
   * `agent.gasLimitReached` to the acting session. Absent for ChatOps / workflow / other callers,
   * which still get the deterministic disclosure line in the reply.
   */
  notifyGasLimit?: NotifyGasLimit;
  /**
   * A point-in-time turn (`nimbus ask --at`, Phase 10 IC1). The model is told the instant (in the prompt both
   * execution paths share), and the honesty block (as-of line, history start, Gaps) is appended by
   * `appendDeterministicDisclosures` from the facts the turn's searches recorded - never asked of the model.
   * `searched` is the facts already known before the model ran (the local-router context's own search);
   * the agent's `searchLocalIndex` calls add theirs to the request store.
   */
  pointInTime?: {
    readonly atMs: number;
    readonly zone: string;
    readonly searched: readonly PointInTimeFacts[];
    readonly fallbackHistoryStartMs: number | null;
  };
};

function isTextDeltaChunk(chunk: unknown): chunk is {
  type: "text-delta";
  payload: { text: string };
} {
  if (chunk === null || typeof chunk !== "object" || Array.isArray(chunk)) {
    return false;
  }
  const rec = chunk as Record<string, unknown>;
  if (rec["type"] !== "text-delta") {
    return false;
  }
  const payload = rec["payload"];
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return false;
  }
  const text = (payload as Record<string, unknown>)["text"];
  return typeof text === "string";
}

export function shouldUseLocalRouter(
  p: Pick<RunConversationalAgentParams, "llmRouter" | "agent">,
): boolean {
  if (p.llmRouter === undefined) {
    return false;
  }
  if (p.agent === undefined) {
    return true;
  }
  // `enforce_air_gap` FORCES the local router, independent of `prefer_local`. It is a
  // REFUSAL, not a preference, so it must not be conditional on a preference being set a
  // particular way: with `prefer_local = false` this returned false, `runTurn` never
  // consulted the router at all, and the prompt went straight to the Mastra agent -- a
  // cloud-backed model resolved through `@mastra/core`, outside the route table and
  // therefore outside the I29 wrapper, so not even a ledger row recorded it.
  //
  // This is the pair to the guard in `runTurn`'s catch: that one refuses the fallback AFTER
  // the router fails, this one refuses to skip the router in the first place. Closing only
  // one leaves the other reachable.
  return p.llmRouter.prefersLocal() || p.llmRouter.enforcesAirGap();
}

/** Run the turn through the local LLM router. Throws on router failure (caller decides fallback). */
async function runViaLocalRouter(
  llmRouter: LlmRouter,
  promptArg: PromptArg,
  p: RunConversationalAgentParams,
  guard: AnswerGuard,
): Promise<{ reply: string; modelMeta?: LlmGenerateResult }> {
  const routerPrompt =
    typeof promptArg === "string"
      ? promptArg
      : promptArg.map((m) => `${m.role}: ${m.content}`).join("\n\n");
  const shown = guard.stream(p.sendChunk);
  let streamedAnyToken = false;
  const onToken =
    p.stream === true
      ? (token: string): void => {
          streamedAnyToken ||= token.length > 0;
          shown.push(token);
        }
      : undefined;
  const generated = llmRouter.generate({
    task: "agent_step",
    prompt: routerPrompt,
    systemPrompt: localRouterSystemPrompt(
      p.agentName ?? "nimbus",
      p.localContextItems !== undefined,
    ),
    maxTokens: 2048,
    temperature: 0.2,
    stream: p.stream,
    ...(onToken === undefined ? {} : { onToken }),
    ...(p.signal === undefined ? {} : { signal: p.signal }),
  });
  const result = await generated.finally(shown.end);
  const text = answerOrNotice(result.text);
  if (p.stream && (!streamedAnyToken || text !== result.text)) {
    shown.push(text);
    shown.end();
  }
  const reply = guard.text(text);
  return { reply, modelMeta: { ...result, text: reply } };
}

/** Run the turn through the Mastra agent (streaming or one-shot). */
async function runViaAgent(
  agent: Agent,
  promptArg: PromptArg,
  p: RunConversationalAgentParams,
  maxSteps: number,
  guard: AnswerGuard,
): Promise<{ reply: string; stepBudgetExhausted?: StepBudgetExhausted }> {
  const options = {
    maxSteps,
    ...(p.signal === undefined ? {} : { abortSignal: p.signal }),
  };
  if (!p.stream) {
    const out = await agent.generate(promptArg, options);
    // Read as `unknown`: a test double (or an SDK shape change) may omit either field, and a
    // missing field must mean "not exhausted", never a throw out of a turn that answered.
    const outRec = out as unknown as Record<string, unknown>;
    return withExhaustion(
      guard.text(out.text),
      detectStepBudgetExhaustion(outRec["finishReason"], outRec["steps"], maxSteps),
    );
  }
  const streamOut = await agent.stream(promptArg, options);
  const shown = guard.stream(p.sendChunk);
  try {
    for await (const chunk of streamOut.fullStream) {
      if (isTextDeltaChunk(chunk) && chunk.payload.text.length > 0) shown.push(chunk.payload.text);
    }
  } finally {
    shown.end();
  }
  const reply = guard.text(await streamOut.text);
  const streamRec = streamOut as unknown as Record<string, unknown>;
  // `@mastra/core` REJECTS any delayed promise still pending when the stream finishes. Today every
  // finish path that resolves `text` also resolves these two, but detection must never be what
  // fails a turn that already answered, so a rejection reads as "not exhausted".
  const [finishReason, steps] = await Promise.all([
    settleOrUndefined(streamRec["finishReason"]),
    settleOrUndefined(streamRec["steps"]),
  ]);
  return withExhaustion(reply, detectStepBudgetExhaustion(finishReason, steps, maxSteps));
}

async function settleOrUndefined(value: unknown): Promise<unknown> {
  try {
    return await value;
  } catch {
    return undefined;
  }
}

function withExhaustion(
  reply: string,
  exhausted: StepBudgetExhausted | undefined,
): { reply: string; stepBudgetExhausted?: StepBudgetExhausted } {
  return exhausted === undefined ? { reply } : { reply, stepBudgetExhausted: exhausted };
}

/**
 * The router-vs-agent fork, MOVED verbatim out of `runConversationalAgent` so the disclosure
 * append below has exactly one return to wrap. If this function's body differs from what the
 * caller used to contain by anything other than its signature, the change is wrong: a feature
 * that appends a sentence must not alter which turns survive.
 */
/**
 * `toolless` reports that the answer came from `runViaLocalRouter`, which passes no tools —
 * `LlmGenerateOptions` has no `tools` field at all. It is NOT the same as "took the local
 * branch": the catch below falls back to the Mastra agent, which DOES have the negation tools,
 * so a turn that started local and fell back must not carry a disclosure saying they were
 * unavailable (F21).
 */
type ConversationalTurnResult = {
  reply: string;
  modelMeta?: LlmGenerateResult;
  toolless: boolean;
  /**
   * Set only on the fallback arm below: the local router threw and the turn silently re-ran on
   * the Mastra agent (`nimbus explain last`, spec §4.2). Carried alongside `toolless: false` —
   * the two are not mutually exclusive, since local retrieval context can still have been built
   * for a turn that ultimately answered through the agent.
   */
  fallbackFromLocalRouter?: { error: string };
  /**
   * Set only when the Mastra agent's step budget stopped the turn while the model still wanted
   * tools (`engine/step-budget.ts`). Never set on the toolless local-router path.
   */
  stepBudgetExhausted?: StepBudgetExhausted;
};

async function runTurn(
  p: RunConversationalAgentParams,
  promptFor: (hasTools: boolean) => PromptArg,
  maxSteps: number,
  guard: AnswerGuard,
): Promise<ConversationalTurnResult> {
  const llmRouter = p.llmRouter;
  if (llmRouter !== undefined && shouldUseLocalRouter(p)) {
    try {
      return {
        ...(await runViaLocalRouter(llmRouter, promptFor(false), p, guard)),
        toolless: true,
      };
    } catch (e) {
      throwIfAskStopped(p.signal);
      if (p.agent === undefined) {
        throw e;
      }
      // `enforce_air_gap` is a REFUSAL, not a preference (see `LlmRouter.enforcesAirGap`).
      // Falling back to the Mastra agent here would send the prompt to a cloud vendor --
      // outside the route table, so outside the I29 wrapper too, meaning not even a ledger
      // row would record it. Surface the local failure instead.
      if (llmRouter.enforcesAirGap()) {
        throw e;
      }
      conversationalLog.warn({ err: e }, "local LLM router failed; falling back to agent");
      return {
        ...(await runViaAgent(p.agent, promptFor(true), p, maxSteps, guard)),
        toolless: false,
        fallbackFromLocalRouter: { error: String(e) },
      };
    }
  }
  if (p.agent === undefined) {
    throw new Error("No conversational agent or local LLM router configured");
  }
  return { ...(await runViaAgent(p.agent, promptFor(true), p, maxSteps, guard)), toolless: false };
}

/**
 * Drain the turn's negation disclosures and append them to BOTH the streamed output and the
 * returned reply, so the desktop app cannot show less than the CLI. Identity when nothing was
 * recorded — the default turn's reply must not move.
 *
 * The stream has already been sent by the time this runs, so the disclosure necessarily arrives
 * last. That is deliberate: it qualifies an answer the user has already begun reading.
 */
/**
 * Append every disclosure this turn OWES the reader, as one deterministic block.
 *
 * Two sources, one path on purpose. The negation lines were already constructed here rather
 * than requested of the model, and F14 needs exactly the same guarantee for context truncation:
 * a note that the model was asked to add is a note it can drop, and the answer it would have
 * dropped it from is a confident, well-formed, incomplete list that no reader can distinguish
 * from a correct one. Streaming clients get the block as a final chunk, since the reply text
 * they render came from chunks and never from the returned string.
 */
function appendDeterministicDisclosures<
  T extends {
    reply: string;
    toolless: boolean;
    stepBudgetExhausted?: StepBudgetExhausted;
    modelMeta?: LlmGenerateResult;
  },
>(res: T, p: RunConversationalAgentParams): T {
  const lines = drainNegationDisclosures();
  // F21: the tool-less path records nothing, so an EMPTY `lines` there is ambiguous — the
  // appender cannot tell "nothing to disclose" from "the disclosing component never ran". The
  // three negation tools live on the Mastra agent only, and `runViaLocalRouter` passes none, so
  // a negation-shaped question answered that way came from unconstrained generation. Left
  // silent, `nimbus ask` replied "No one." to a question `nimbus query` REFUSES outright.
  if (res.toolless && isNegationShapedQuestion(p.input)) {
    lines.push(NEGATION_TOOLS_UNAVAILABLE_LINE);
  }
  // The local model only: an agent that took over searched with its own tools, unlimited.
  if (res.toolless && p.sourceScopeLine !== undefined) lines.push(p.sourceScopeLine);
  const truncation =
    p.localContextTruncation === undefined
      ? undefined
      : contextTruncationLine(p.localContextTruncation);
  if (truncation !== undefined) lines.push(truncation);
  // F23: the exact count, when the question asked for one. The model answered "how many PRs are in the index?"
  // with 3, then 2.2, against a true 173: it was describing the retrieved items.
  if (p.indexCountLine !== undefined) lines.push(p.indexCountLine);
  // Phase 10 IC1: the as-of block, from the facts the turn's searches recorded. Constructed here so the
  // router and agent paths cannot disclose differently, and never asked of the model.
  if (p.pointInTime !== undefined) {
    const facts = combinePointInTimeFacts(
      p.pointInTime.atMs,
      [...p.pointInTime.searched, ...drainPointInTimeFacts()],
      p.pointInTime.fallbackHistoryStartMs,
    );
    lines.push(...pointInTimeDisclosure({ ...facts, zone: p.pointInTime.zone }));
  }
  // C2: the step budget stopped the agent while it still wanted tools, so the text above may be
  // missing what those calls would have fetched. Constructed here, never asked of the model.
  if (res.stepBudgetExhausted !== undefined) {
    lines.push(stepBudgetExhaustedLine(res.stepBudgetExhausted.cap));
  }
  // A lower `route_priority` route answered because a higher one was down: say so, built from the router's record.
  const fallbackNote =
    res.modelMeta === undefined ? undefined : failoverNoteForResult(res.modelMeta);
  if (fallbackNote !== undefined) lines.push(fallbackNote);
  if (lines.length === 0) {
    return res;
  }
  const text = `${closingFence(res.reply)}\n\n${lines.join("\n")}`;
  if (p.stream) {
    p.sendChunk(text);
  }
  return { ...res, reply: `${res.reply}${text}` };
}

/** The answer with what Nimbus itself says about its items (`AnswerGuard.notes`). */
function withItemNotes<T extends { reply: string; toolless: boolean }>(
  res: T,
  p: RunConversationalAgentParams,
  guard: AnswerGuard,
): T {
  const notes = guard.notes(res.reply, p.pointInTime !== undefined, res.toolless);
  if (notes.length === 0) return res;
  const text = `${closingFence(res.reply)}\n\n${notes.join("\n\n")}`;
  if (p.stream) p.sendChunk(text);
  return { ...res, reply: `${res.reply}${text}` };
}

/**
 * Tell the acting session the step budget ran out. Best-effort: the turn already produced an
 * answer (with the disclosure line in it), so a notifier that throws — e.g. a session whose
 * socket closed mid-turn — must not turn that answer into a failure.
 */
function notifyGasLimitSafely(p: RunConversationalAgentParams, ex: StepBudgetExhausted): void {
  if (p.notifyGasLimit === undefined) return;
  try {
    p.notifyGasLimit({ limit: "steps", cap: ex.cap, used: ex.used });
  } catch (err) {
    conversationalLog.warn({ err }, "agent.gasLimitReached notification failed");
  }
}

/**
 * `storedReply` is what memory keeps: the reply without the status line, which is no part of what was
 * said and would tell the episodic summariser about an item (I61).
 *
 * `toolless` and `fallbackFromLocalRouter` ride along on this return value deliberately — they
 * are internal bookkeeping for `nimbus explain last` (spec §4.2), not part of what a CLIENT sees.
 * `run-ask.ts`'s `answerConversationally` reads them to build the explain record and then
 * constructs `runAsk`'s own `{ reply, modelMeta? }` return explicitly, so neither field rides out
 * through `runAsk` into an IPC response a client might come to depend on.
 */
export async function runConversationalAgent(
  p: RunConversationalAgentParams,
): Promise<ConversationalTurnResult & { storedReply: string }> {
  const maxSteps = Config.conversationalAgentMaxSteps;
  const trimmed = p.input.trim();
  if (trimmed === "") {
    return { reply: "", storedReply: "", toolless: true };
  }

  // Injected HERE, for the router and the agent alike, so both paths carry it. Neither
  // `runViaLocalRouter`'s `systemPrompt` nor the Mastra agents' baked `instructions` mention
  // these modes — see `devil-advocate.ts` and `persona.ts`.
  //
  // ORDER IS DELIBERATE (design § 5.4): persona outermost, devil innermost. The devil
  // directive is the one that must not be diluted, and proximity to the question is the
  // cheapest emphasis available. Both are identity functions when inactive, so a default
  // gateway's prompt is unchanged.
  const promptFor = (hasTools: boolean): PromptArg => {
    const personaPrompt = applyPersona(
      applyDevilAdvocate(
        withPointInTimeInstruction(
          buildPromptText(trimmed, joinContext(p.episodicRecall, p.localContext), hasTools),
          p.pointInTime?.atMs,
        ),
        p.devil,
      ),
      p.persona,
    );
    const promptWithContext =
      p.verbosity === undefined || p.verbosity === ""
        ? personaPrompt
        : `${p.verbosity}\n\n${personaPrompt}`;
    return buildPromptArg(promptWithContext, p.priorTurns ?? []);
  };

  try {
    forgetGivenItems();
    const guard = new AnswerGuard(p.userText ?? p.input, p.localContextItems ?? []);
    const turn = await runTurn(p, promptFor, maxSteps, guard);
    // The agent's stream may simply end when it is aborted; a stopped turn has no answer to return.
    throwIfAskStopped(p.signal);
    const disclosed = appendDeterministicDisclosures(turn, p);
    const res = { ...withItemNotes(disclosed, p, guard), storedReply: disclosed.reply };
    if (res.stepBudgetExhausted !== undefined) {
      notifyGasLimitSafely(p, res.stepBudgetExhausted);
    }
    return res;
  } catch (e) {
    // A step that recorded a disclosure and then threw must not leave it sitting in the
    // (possibly shared, e.g. workflow.run's one-store-per-workflow) request store for the
    // NEXT turn to drain and misattribute to its own reply. Discard rather than append: the
    // turn that recorded it never produced an answer to qualify.
    drainNegationDisclosures();
    drainPointInTimeFacts();
    throwIfAskStopped(p.signal);
    const typed = agentErrorFromCaughtError(e, undefined, {
      enforceAirGap: p.llmRouter?.enforcesAirGap() === true,
    });
    if (typed !== null) {
      throw typed;
    }
    conversationalLog.warn({ err: e }, "conversational agent turn failed");
    throw new Error(sanitizeExternalError(e));
  }
}
