import type { Database } from "bun:sqlite";
import { Mastra } from "@mastra/core";
import type { ToolsInput } from "@mastra/core/agent";
import { Agent } from "@mastra/core/agent";
import { ModelRouterLanguageModel } from "@mastra/core/llm";
import { buildComputerUseTools } from "../computer-use/cu-tools.ts";
import type { NimbusPersonalizationToml } from "../config/personalization-toml.ts";
import { Config } from "../config.ts";
import { writeToolCallLog } from "../db/tool-call-log.ts";
import { wrapLedgeredMastraModel } from "../egress/mastra-model-egress.ts";
import type { LocalIndex } from "../index/local-index.ts";
import type { OncallServiceBinding } from "../index/oncall-now-query.ts";
import type { SessionMemoryStore } from "../memory/session-memory-store.ts";
import {
  buildModelGeneratedTools,
  isModelCallNotOk,
  type ToolgenModelDoorSource,
} from "../toolgen/toolgen-model-door.ts";
import { createIndexTools } from "./agent/index-tools.ts";
import { createLookupTools } from "./agent/lookup-tools.ts";
import { createSessionMemoryTools } from "./agent/session-memory-tools.ts";
import { AGENT_FOCUS } from "./agent-choice.ts";
import {
  getAgentRequestComputerUse,
  getAgentRequestConnectorWriteExecutor,
  getAgentRequestPointInTimeMs,
  getAgentRequestSessionId,
  getAgentRequestToolgenModelAsk,
  getAgentRequestUserMcpExecutor,
  recordExplainToolCall,
} from "./agent-request-context.ts";
import {
  AGENT_ENVELOPE_NOTE,
  AGENT_TOOL_GUIDANCE,
  DEVOPS_TOOL_HINT,
} from "./agent-tool-guidance.ts";
import type { CollectedToolCall } from "./ask-explain-types.ts";
import { createAuditLogTool, withoutUnofferedAuditLogTool } from "./audit-log-tool.ts";
import {
  buildConnectorWriteAgentTools,
  type ConnectorWriteToolSource,
} from "./connector-write-agent-tools.ts";
import { createNegationTools } from "./negation-tools.ts";
import { createOncallNowTool } from "./oncall-now-tool.ts";
import { applyToolPreferences } from "./personalization.ts";
import { POINT_IN_TIME_TOOL_IDS } from "./point-in-time.ts";
import { wrapToolOutput } from "./tool-output-envelope.ts";
import { buildUserMcpAgentTools, type UserMcpAgentToolSource } from "./user-mcp-agent-tools.ts";
import { createWhoOwnsTool } from "./who-owns-tool.ts";

/**
 * Reads the `searchLocalIndex` tool's own ranking summary off its raw result, for `nimbus explain
 * last` (spec §2.5, §4.5). A read of an already-computed value, never a recomputation — and a
 * real type guard rather than a cast, since the tool's return value is external/untrusted data.
 * Every field of every `sourceSummary` element is checked; a malformed element (missing/wrong-typed
 * `type` or `count`, not just `service`) is DROPPED rather than half-populated with a cast.
 *
 * Exported for direct unit testing (mirrors `toRouterModelId`): it is a pure function of its
 * argument, and fabricating a malformed `sourceSummary` element through the real
 * `searchLocalIndex` tool (which only ever produces well-formed ones) is not possible without
 * reaching into `context-ranker.ts`'s internals.
 */
export function readRanking(raw: unknown): CollectedToolCall["ranking"] | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r["totalMatches"] !== "number" || typeof r["itemsInWindow"] !== "number") {
    return undefined;
  }
  const summary = Array.isArray(r["sourceSummary"]) ? r["sourceSummary"] : [];
  return {
    totalMatches: r["totalMatches"],
    itemsInWindow: r["itemsInWindow"],
    sourceSummary: summary.flatMap((g) => {
      if (g === null || typeof g !== "object") return [];
      const group = g as Record<string, unknown>;
      const { service, type, count } = group;
      return typeof service === "string" && typeof type === "string" && typeof count === "number"
        ? [{ service, type, count }]
        : [];
    }),
  };
}

function wrapToolForLlm<T>(
  service: string,
  tool: string,
  toolDef: T,
  auditDb: Database | undefined,
  /**
   * Optional: whether a RETURNED result is a failure (a refusal or an error object the tool returns
   * instead of throwing), so the tool-call log and `nimbus explain last` record it as `error`. The
   * result still reaches the model through the envelope either way.
   */
  isNotOk?: (raw: unknown) => boolean,
): T {
  const td = toolDef as unknown as {
    execute?: (input: unknown, ctx?: unknown) => Promise<unknown>;
  };
  const original = td.execute;
  if (original === undefined) return toolDef;
  return {
    ...(toolDef as object),
    execute: async (input: unknown, ctx?: unknown): Promise<string> => {
      const sessionId = getAgentRequestSessionId() ?? null;
      const calledAt = Date.now();
      let status: "ok" | "error" = "ok";
      let envelope: string;
      let raw: unknown;
      try {
        raw = await original(input, ctx);
        envelope = wrapToolOutput({ service, tool }, raw);
        if (isNotOk?.(raw) === true) status = "error";
      } catch (err) {
        status = "error";
        envelope = wrapToolOutput({ service, tool }, { error: String(err) });
        if (auditDb !== undefined) {
          writeToolCallLog(auditDb, {
            sessionId,
            toolId: tool,
            service,
            calledAt,
            durationMs: Date.now() - calledAt,
            resultEnvelope: envelope,
            status,
            params: input,
          });
        }
        recordExplainToolCall({
          toolId: tool,
          service,
          status,
          durationMs: Date.now() - calledAt,
          params: input,
        });
        throw err;
      }
      if (auditDb !== undefined) {
        writeToolCallLog(auditDb, {
          sessionId,
          toolId: tool,
          service,
          calledAt,
          durationMs: Date.now() - calledAt,
          resultEnvelope: envelope,
          status,
          params: input,
        });
      }
      const ranking = tool === "searchLocalIndex" ? readRanking(raw) : undefined;
      recordExplainToolCall({
        toolId: tool,
        service,
        status,
        durationMs: Date.now() - calledAt,
        params: input,
        ...(ranking !== undefined ? { ranking } : {}),
      });
      return envelope;
    },
  } as unknown as T;
}

/**
 * Builds the `"<provider>/<model>"` router id Mastra resolves against.
 *
 * The `includes("/")` branch is load-bearing and replaces the old `toMastraModelId`: an operator
 * may set `[llm.remote.<vendor>] model` to EITHER a bare model name (`claude-sonnet-4-6`) or an
 * already-qualified router id (`anthropic/claude-sonnet-4-6`).
 * Unconditionally prefixing the vendor would turn the second form into
 * `anthropic/anthropic/claude-sonnet-4-6`, which resolves to nothing.
 *
 * Unlike `toMastraModelId`, the vendor is no longer GUESSED from the model name's shape — it is
 * whatever `[llm.remote.<vendor>]` was enabled, so a `gpt-`-prefixed override under an enabled
 * Anthropic vendor no longer silently retargets OpenAI.
 */
export function toRouterModelId(providerId: string, modelId: string): string {
  const s = modelId.trim();
  return s.includes("/") ? s : `${providerId}/${s}`;
}

export type NimbusEngineAgentDeps = {
  localIndex: LocalIndex;
  /**
   * The resolved cloud vendor this agent talks to. REQUIRED for the agent to exist at all: when
   * no `[llm.remote.*]` vendor is enabled and keyed, `gateway-main.ts` does not construct the
   * agent, and `resolveEngineAgent` returns `undefined`.
   *
   * This replaces `getEffectiveAgentModel()`. That read `[llm] remote_model` and let
   * `@mastra/core` resolve `ANTHROPIC_API_KEY` from the ENVIRONMENT on its own — so the default
   * `nimbus ask` was a hole exactly the size of the per-vendor opt-in: a capability that turned
   * itself on because a credential happened to exist. That is the air-gap defect's shape, one
   * level up.
   */
  vendor: { providerId: string; modelId: string; apiKey: string };
  /** Where `wrapLedgeredMastraModel` appends this agent's `model`-class egress rows. */
  egressDb: Database;
  agentModel?: string;
  contextWindowItems?: number;
  searchServicePriority?: ReadonlyMap<string, number>;
  sessionMemoryStore?: SessionMemoryStore;
  auditDb?: Database;
  /**
   * The `[ci.service.*]` bindings `oncall_now` resolves a service name through, as a function so a
   * config edit applies on the next call (it degrades to none when the config is unreadable).
   */
  oncallServiceConfigs?: () => readonly OncallServiceBinding[];
  /** The ownership roots `who_owns` resolves a path against (as `nimbus owners`); absent → it refuses. */
  ownershipRoots?: () => readonly string[];
  /**
   * The owner's SAVED generated tools (I60; `toolgen/toolgen-model-door.ts`), offered PER REQUEST
   * only when the turn carries the owner-only approval (`getAgentRequestToolgenModelAsk`). Every
   * call asks a person over its verbatim input before anything spawns.
   */
  toolgen?: ToolgenModelDoorSource;
  /**
   * User MCP servers opted into model access (`connector add --mcp --model`), offered PER REQUEST
   * only with a user-MCP executor in the request context (`getAgentRequestUserMcpExecutor`, the
   * local owner); without one `toolsFor` never calls `listTools`, so no user server is spawned.
   */
  userMcp?: UserMcpAgentToolSource;
  /**
   * The model's connector-write door (Phase 9.7): one tool per enabled, offerable first-party write,
   * offered PER REQUEST only with a connector-write executor (`getAgentRequestConnectorWriteExecutor`,
   * the local owner's non-demo `cli`/`ui` turn); without one nothing is listed or spawned.
   */
  connectorWrites?: ConnectorWriteToolSource;
  /** The owner's `[personalization]`, read per request and applied last (it only removes or reorders). */
  personalization?: {
    get: () => NimbusPersonalizationToml | undefined;
    warn: (name: string, message: string) => void;
  };
};

export function createNimbusEngineAgent(deps: NimbusEngineAgentDeps): {
  mastra: Mastra;
  agent: Agent;
  agentsByName: { nimbus: Agent; devops: Agent; research: Agent };
} {
  // `deps.agentModel` is an INJECTION SEAM for tests, not a config path: nothing in production
  // supplies it, so the model is `[llm.remote.<vendor>] model`. It is spelled out because the
  // comment that stood here until 2026-08-28 claimed `NIMBUS_AGENT_MODEL` / `[llm] remote_model`
  // "still override the MODEL NAME within the enabled vendor" — which was never wired. Slice 2b
  // left `getEffectiveAgentModel()` without a caller, so both keys were inert while
  // `cli-reference.md` still documented `nimbus config set llm.remote_model` as THE way to pick a
  // cloud model; both are now removed rather than left claiming to work.
  const modelId = deps.agentModel ?? deps.vendor.modelId;
  // Wrapped at the AI-SDK seam: Mastra keeps its own client (which is what makes tool-calling
  // work), and the decorator ledgers every doGenerate/doStream before it runs. See
  // `egress/mastra-model-egress.ts` for why this is not built over `LlmProvider`.
  const model = wrapLedgeredMastraModel(
    deps.egressDb,
    new ModelRouterLanguageModel({
      id: toRouterModelId(deps.vendor.providerId, modelId) as `${string}/${string}`,
      apiKey: deps.vendor.apiKey,
    }),
    { providerId: deps.vendor.providerId, modelId },
  );
  const contextWindowItems = deps.contextWindowItems ?? Config.engineContextWindowItems;
  const searchPriority = deps.searchServicePriority ?? Config.searchServicePriorityMap;

  const { searchLocalIndex, fetchMoreIndexResults, traverseGraph } = createIndexTools({
    localIndex: deps.localIndex,
    contextWindowItems,
    searchPriority,
  });
  const { resolvePerson, listConnectors } = createLookupTools({ localIndex: deps.localIndex });

  const getAuditLog = createAuditLogTool(deps.localIndex);

  const sessionMemory =
    deps.sessionMemoryStore === undefined
      ? undefined
      : createSessionMemoryTools(() => deps.sessionMemoryStore);

  let sessionHint = "";
  if (deps.sessionMemoryStore !== undefined) {
    sessionHint =
      " When the client passes sessionId on agent.invoke, use recallSessionMemory for cross-turn references and appendSessionMemory only for explicit durable notes.";
  }

  const negationTools = createNegationTools({ localIndex: deps.localIndex });
  const oncallNowTool = createOncallNowTool({
    localIndex: deps.localIndex,
    serviceConfigs: deps.oncallServiceConfigs ?? (() => []),
  });
  const whoOwnsTool = createWhoOwnsTool({
    localIndex: deps.localIndex,
    roots: deps.ownershipRoots ?? (() => []),
  });

  const baseTools = {
    searchLocalIndex: wrapToolForLlm("index", "searchLocalIndex", searchLocalIndex, deps.auditDb),
    fetchMoreIndexResults: wrapToolForLlm(
      "index",
      "fetchMoreIndexResults",
      fetchMoreIndexResults,
      deps.auditDb,
    ),
    traverseGraph: wrapToolForLlm("index", "traverseGraph", traverseGraph, deps.auditDb),
    resolvePerson: wrapToolForLlm("people", "resolvePerson", resolvePerson, deps.auditDb),
    listConnectors: wrapToolForLlm("connectors", "listConnectors", listConnectors, deps.auditDb),
    getAuditLog: wrapToolForLlm("audit", "getAuditLog", getAuditLog, deps.auditDb),
    findPrsNotTouching: wrapToolForLlm(
      "index",
      "findPrsNotTouching",
      negationTools.findPrsNotTouching,
      deps.auditDb,
    ),
    findDeploymentsWithoutIncident: wrapToolForLlm(
      "index",
      "findDeploymentsWithoutIncident",
      negationTools.findDeploymentsWithoutIncident,
      deps.auditDb,
    ),
    findPeopleWithoutReviews: wrapToolForLlm(
      "people",
      "findPeopleWithoutReviews",
      negationTools.findPeopleWithoutReviews,
      deps.auditDb,
    ),
    oncall_now: wrapToolForLlm("index", "oncall_now", oncallNowTool, deps.auditDb),
    who_owns: wrapToolForLlm("index", "who_owns", whoOwnsTool, deps.auditDb),
    ...(sessionMemory !== undefined
      ? {
          recallSessionMemory: wrapToolForLlm(
            "session",
            "recallSessionMemory",
            sessionMemory.recallSessionMemory,
            deps.auditDb,
          ),
          appendSessionMemory: wrapToolForLlm(
            "session",
            "appendSessionMemory",
            sessionMemory.appendSessionMemory,
            deps.auditDb,
          ),
        }
      : {}),
  };

  // `tools` is a DynamicArgument (@mastra/core agent.d.ts:876), resolved PER REQUEST, so a tool
  // registered mid-session becomes visible; async is part of that contract.
  const otherToolsFor = async (): Promise<ToolsInput> => ({
    // I63: `getAuditLog` only on a turn whose IPC entry offered it (an owner read kind).
    ...withoutUnofferedAuditLogTool(baseTools),
    // I35 (OR-MCU-1): the computer-use tools of the ONE session this turn's request context binds
    // (the owner's `cli` turn), each call through `runAction`, approvals unicast (OR-MCU-2).
    ...(() => {
      const cu = getAgentRequestComputerUse();
      return cu === undefined ? {} : buildComputerUseTools(cu.session, cu.gateDeps);
    })(),
    // I60: the approval's PRESENCE is the offer decision; the door re-derives it at listing and per call.
    ...(deps.toolgen === undefined || getAgentRequestToolgenModelAsk() === undefined
      ? {}
      : buildModelGeneratedTools(deps.toolgen, (service, tool, def) =>
          // I11. `wrapToolForLlm` is module-private here, so it is passed in; a refused call logs an error.
          wrapToolForLlm(service, tool, def, deps.auditDb, isModelCallNotOk),
        )),
    // The executor's PRESENCE is the offer decision: absent, nothing is listed or spawned.
    ...(deps.userMcp === undefined || getAgentRequestUserMcpExecutor() === undefined
      ? {}
      : await buildUserMcpAgentTools(
          deps.userMcp,
          getAgentRequestUserMcpExecutor,
          (service, tool, def) => wrapToolForLlm(service, tool, def, deps.auditDb),
        )),
  });

  const assembleTools = async (): Promise<ToolsInput> => {
    // A point-in-time turn is offered exactly the time-aware tools and nothing else (plan deviation 14).
    if (getAgentRequestPointInTimeMs() !== undefined) {
      return Object.fromEntries(
        POINT_IN_TIME_TOOL_IDS.map((id) => [id, baseTools[id as keyof typeof baseTools]]),
      ) as ToolsInput;
    }
    const offered: ToolsInput = await otherToolsFor();
    if (
      deps.connectorWrites === undefined ||
      getAgentRequestConnectorWriteExecutor() === undefined
    ) {
      return offered;
    }
    const door = await buildConnectorWriteAgentTools(
      deps.connectorWrites,
      getAgentRequestConnectorWriteExecutor,
      (service, tool, def) => wrapToolForLlm(service, tool, def, deps.auditDb),
      new Set(Object.keys(offered)),
    );
    return { ...offered, ...(door as ToolsInput) };
  };
  // I53 (OR-S4-PERS): the owner's hide list and order are applied to the FINAL map, so they can only remove or reorder.
  const toolsFor = async (): Promise<ToolsInput> =>
    applyToolPreferences(await assembleTools(), deps.personalization?.get(), {
      complete: getAgentRequestConnectorWriteExecutor() !== undefined,
      ...(deps.personalization === undefined ? {} : { warn: deps.personalization.warn }),
    });

  const nimbusAgent = new Agent({
    id: "nimbus-q1",
    name: "Nimbus",
    instructions: `${AGENT_FOCUS.nimbus} ${AGENT_TOOL_GUIDANCE}${sessionHint}\n\n${AGENT_ENVELOPE_NOTE}`,
    model,
    tools: toolsFor,
  });

  const devopsAgent = new Agent({
    id: "nimbus-devops",
    name: "Nimbus DevOps",
    instructions: `${AGENT_FOCUS.devops} ${DEVOPS_TOOL_HINT} ${AGENT_TOOL_GUIDANCE}${sessionHint}\n\n${AGENT_ENVELOPE_NOTE}`,
    model,
    tools: toolsFor,
  });

  const researchAgent = new Agent({
    id: "nimbus-research",
    name: "Nimbus Research",
    instructions: `${AGENT_FOCUS.research} ${AGENT_TOOL_GUIDANCE}${sessionHint}\n\n${AGENT_ENVELOPE_NOTE}`,
    model,
    tools: toolsFor,
  });

  const mastra = new Mastra({
    agents: { nimbus: nimbusAgent, devops: devopsAgent, research: researchAgent },
    logger: false,
  });

  return {
    mastra,
    agent: nimbusAgent,
    agentsByName: {
      nimbus: nimbusAgent,
      devops: devopsAgent,
      research: researchAgent,
    },
  };
}
