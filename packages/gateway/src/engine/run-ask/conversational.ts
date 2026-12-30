import type { Database } from "bun:sqlite";
import { weekStartFor } from "../../config/nimbus-toml.ts";
import { earliestHistoryMs, type PointInTimeFacts } from "../../index/item-history-at.ts";
import { describeSkippedRoutes } from "../../llm/route-failover.ts";
import { gatewayZone } from "../../util/zoned-time.ts";
import { indexCountFor, indexCountLine } from "../index-count-question.ts";
import { resolveAskStyle } from "../personalization.ts";
import {
  type RunConversationalAgentParams,
  type runConversationalAgent,
  shouldUseLocalRouter,
} from "../run-conversational-agent.ts";
import { askedTicketsOf, assigneeAnswer } from "./assignee-list.ts";
import { answeringLocally, isLocalOwnerTurn } from "./episodic.ts";
import { eventAnswer } from "./event-list.ts";
import { conversationalExplainRoute, type ExplainPartial } from "./explain.ts";
import type { ListAnswer } from "./list-context.ts";
import { buildScopedContext, type LocalIndexedContext } from "./local-context.ts";
import type { RunAskParams } from "./param-types.ts";
import { type SourceScope, sourceScopeFor, sourceScopeLine } from "./source-scope.ts";

/** What the retrieval phase of a conversational turn produced, for the agent's input. */
export interface ConversationalTurnContext {
  readonly priorTurns: NonNullable<RunConversationalAgentParams["priorTurns"]>;
  readonly localContext: LocalIndexedContext | undefined;
  readonly memoryBlock: string | undefined;
  readonly countLine: string | undefined;
  readonly sourceScopeLine: string | undefined;
  readonly atMs: number | undefined;
  readonly searchedFacts: readonly PointInTimeFacts[];
  readonly countDb: Database | undefined;
}

/** The agent's input for one conversational turn (one place, so the two doors cannot drift). */
/** Without it the model answers "use only Bitbucket, what is new?" with what it once read about Bitbucket. */
const NOTHING_IN_LIMIT =
  "Nimbus searched the sources this question is limited to and found nothing. " +
  "Say that in one sentence. Do not answer from general knowledge.";

export function conversationalAgentParams(
  p: RunAskParams,
  c: ConversationalTurnContext,
): RunConversationalAgentParams {
  return {
    input: p.input,
    stream: p.stream,
    sendChunk: p.sendChunk,
    ...(p.signal === undefined ? {} : { signal: p.signal }),
    priorTurns: c.priorTurns,
    ...(p.conversationalAgent === undefined ? {} : { agent: p.conversationalAgent }),
    ...(p.agentName === undefined ? {} : { agentName: p.agentName }),
    ...(p.llmRouter === undefined ? {} : { llmRouter: p.llmRouter }),
    ...(c.localContext === undefined
      ? c.sourceScopeLine !== undefined && { localContext: NOTHING_IN_LIMIT }
      : {
          localContext: c.localContext.text,
          localContextItems: c.localContext.given,
          localContextTruncation: c.localContext.truncation,
        }),
    ...(c.memoryBlock === undefined ? {} : { episodicRecall: c.memoryBlock }),
    ...(c.countLine === undefined ? {} : { indexCountLine: c.countLine }),
    ...(c.sourceScopeLine === undefined ? {} : { sourceScopeLine: c.sourceScopeLine }),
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

/** A question that a list answers: the tickets of a person, where people may be named, or things by their time. */
function listAnswer(
  { localIndex, input, paths }: Pick<RunAskParams, "localIndex" | "input" | "paths">,
  scope: SourceScope | undefined,
  namePeople: boolean,
): ListAnswer | undefined {
  const weekStart = weekStartFor(paths?.configDir);
  const clock = { nowMs: Date.now(), zone: gatewayZone(), weekStart };
  const tickets = namePeople ? askedTicketsOf(localIndex, input, scope) : undefined;
  return tickets === undefined
    ? eventAnswer(localIndex, scope?.rest ?? input, scope?.services, clock)
    : assigneeAnswer(localIndex, tickets, clock);
}

/** The indexed context, the exact count and the note on the sources, all read inside the question's own limit. */
export async function retrieveForTurn(
  p: RunAskParams,
  atMs: number | undefined,
  searched: PointInTimeFacts[],
  partial: ExplainPartial,
): Promise<
  Pick<ConversationalTurnContext, "localContext" | "countLine" | "sourceScopeLine" | "countDb">
> {
  // Same guard as `countIndexedItems`: `localIndex.getDatabase` is optional on the interface, and
  // a test stub without it must not take the whole turn down over a disclosure line.
  const countDb =
    typeof p.localIndex.getDatabase === "function" ? p.localIndex.getDatabase() : undefined;
  const scope = sourceScopeFor(countDb, p.input);
  // The "N indexed" line is a CURRENT count: omitted on a point-in-time turn.
  const count =
    countDb === undefined || atMs !== undefined
      ? undefined
      : indexCountFor(countDb, p.input, scope);
  const countLine = count === undefined ? undefined : indexCountLine(count);
  if (scope !== undefined) {
    const { services, strict, missing } = scope;
    partial.sources = { services, strict, missing };
  }
  if (!shouldBuildLocalContext(p)) {
    return { localContext: undefined, countLine, sourceScopeLine: undefined, countDb };
  }
  const namePeople = atMs === undefined && (await mayNamePeople(p));
  const list =
    countDb === undefined || atMs !== undefined ? undefined : listAnswer(p, scope, namePeople);
  if (list !== undefined) {
    // Its line holds the number in the list; the count line is of the whole index.
    const outcome = list.context === undefined ? "nothing" : "items";
    const lines = [scope && sourceScopeLine(scope, outcome), list.line];
    return {
      localContext: list.context,
      countLine: undefined,
      sourceScopeLine: lines.filter((line) => line !== undefined).join("\n"),
      countDb,
    };
  }
  const built = await buildScopedContext(p.localIndex, p.input, scope, atMs, searched, {
    namePeople,
  });
  return {
    localContext: built.context,
    countLine,
    sourceScopeLine:
      scope === undefined || built.outcome === undefined
        ? undefined
        : sourceScopeLine(scope, built.outcome),
    countDb,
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
 * Whether an item's author may be named in the indexed context: only on the local owner's own turn,
 * and only when the answer cannot leave the machine. The context is built for the local router, but
 * the router may route or fail over to a remote model, and when it throws the same prompt goes to
 * the agent (a cloud vendor) unless air-gap is enforced. A ChatOps, HTTP or MCP turn posts its reply
 * elsewhere whatever model wrote it. Episodic recall asks the same two questions (I61). A router
 * that cannot say counts as not known to be local: no name.
 */
export async function mayNamePeople(
  p: Pick<RunAskParams, "llmRouter" | "conversationalAgent" | "offerConnectorWriteTools" | "paths">,
): Promise<boolean> {
  if (!isLocalOwnerTurn(p)) return false;
  try {
    return await answeringLocally(p);
  } catch {
    return false;
  }
}

/** Indexed context is built for every turn the local router answers, which has no tools to look with. */
export function shouldBuildLocalContext(
  p: Pick<RunAskParams, "llmRouter" | "conversationalAgent">,
): boolean {
  const { llmRouter, conversationalAgent: agent } = p;
  if (llmRouter === undefined) return false;
  return shouldUseLocalRouter({ llmRouter, ...(agent === undefined ? {} : { agent }) });
}
