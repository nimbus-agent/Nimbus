import type { Database } from "bun:sqlite";
import { earliestHistoryMs, type PointInTimeFacts } from "../../index/item-history-at.ts";
import { describeSkippedRoutes } from "../../llm/route-failover.ts";
import { gatewayZone } from "../../util/zoned-time.ts";
import { resolveAskStyle } from "../personalization.ts";
import type { RunAskParams } from "../run-ask.ts";
import type {
  RunConversationalAgentParams,
  runConversationalAgent,
} from "../run-conversational-agent.ts";
import { answeringLocally } from "./episodic.ts";
import { conversationalExplainRoute, type ExplainPartial } from "./explain.ts";
import { buildLocalIndexedContext, type LocalIndexedContext } from "./local-context.ts";

/** What the retrieval phase of a conversational turn produced, for the agent's input. */
export interface ConversationalTurnContext {
  readonly priorTurns: NonNullable<RunConversationalAgentParams["priorTurns"]>;
  readonly localContext: LocalIndexedContext | undefined;
  readonly memoryBlock: string | undefined;
  readonly countLine: string | undefined;
  readonly atMs: number | undefined;
  readonly searchedFacts: readonly PointInTimeFacts[];
  readonly countDb: Database | undefined;
}

/** The agent's input for one conversational turn (one place, so the two doors cannot drift). */
export function conversationalAgentParams(
  p: RunAskParams,
  c: ConversationalTurnContext,
): RunConversationalAgentParams {
  return {
    input: p.input,
    stream: p.stream,
    sendChunk: p.sendChunk,
    priorTurns: c.priorTurns,
    ...(p.conversationalAgent === undefined ? {} : { agent: p.conversationalAgent }),
    ...(p.agentName === undefined ? {} : { agentName: p.agentName }),
    ...(p.llmRouter === undefined ? {} : { llmRouter: p.llmRouter }),
    ...(c.localContext === undefined
      ? {}
      : { localContext: c.localContext.text, localContextTruncation: c.localContext.truncation }),
    ...(c.memoryBlock === undefined ? {} : { episodicRecall: c.memoryBlock }),
    ...(c.countLine === undefined ? {} : { indexCountLine: c.countLine }),
    ...(p.devil === true ? { devil: true } : {}),
    ...(c.atMs === undefined
      ? {}
      : {
          pointInTime: {
            atMs: c.atMs,
            zone: gatewayZone(),
            searched: c.searchedFacts,
            fallbackHistoryStartMs: c.countDb === undefined ? null : earliestHistoryMs(c.countDb),
          },
        }),
    // Per turn (D3): `[persona]` with `[personalization]` tone, plus its verbosity sentence.
    ...resolveAskStyle(p.paths.configDir),
    ...(p.notifyGasLimit === undefined ? {} : { notifyGasLimit: p.notifyGasLimit }),
  };
}

/** Records what the agent turn did on the explain record (fallback, step budget, model, route). */
export function noteConversationalOutcome(
  partial: ExplainPartial,
  result: Awaited<ReturnType<typeof runConversationalAgent>>,
  localContext: LocalIndexedContext | undefined,
): void {
  if (result.fallbackFromLocalRouter !== undefined) {
    partial.fallbackFromLocalRouter = result.fallbackFromLocalRouter;
  }
  if (result.stepBudgetExhausted !== undefined) {
    partial.stepBudgetExhausted = result.stepBudgetExhausted;
  }
  if (result.modelMeta !== undefined) {
    partial.modelRoute = {
      provider: result.modelMeta.provider,
      model: result.modelMeta.modelUsed,
      isLocal: result.modelMeta.isLocal,
      ...(result.modelMeta.failover === undefined
        ? {}
        : { fallbackFrom: describeSkippedRoutes(result.modelMeta.failover.skipped) }),
    };
  }
  partial.route = conversationalExplainRoute(result.toolless, localContext);
}

/**
 * Whether an item's author may be named in the indexed context: only when the answer cannot leave
 * the machine. The context is built for the local router, but the router may route or fail over
 * to a remote model, and when it throws the same prompt goes to the agent (a cloud vendor) unless
 * air-gap is enforced. That is the question episodic recall already asks (`answeringLocally`,
 * I61), so it is asked the same way here. A router that cannot say counts as not known to be
 * local: no name.
 */
export async function mayNamePeople(
  p: Pick<RunAskParams, "llmRouter" | "conversationalAgent">,
): Promise<boolean> {
  try {
    return await answeringLocally(p);
  } catch {
    return false;
  }
}

/** The indexed context of one conversational turn, or nothing when none is built for it. */
export async function indexedContextFor(
  p: RunAskParams,
  atMs: number | undefined,
  searched: PointInTimeFacts[],
): Promise<LocalIndexedContext | undefined> {
  if (!shouldBuildLocalContext(p)) return undefined;
  return buildLocalIndexedContext(p.localIndex, p.input, atMs, searched, {
    namePeople: await mayNamePeople(p),
  });
}

/** Indexed context is built for the local router: always with no agent, else only when it is preferred. */
export function shouldBuildLocalContext(p: RunAskParams): boolean {
  if (p.llmRouter === undefined) {
    return false;
  }
  if (p.conversationalAgent === undefined) {
    return true;
  }
  return p.llmRouter.prefersLocal();
}
