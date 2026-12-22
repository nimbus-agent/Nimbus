/**
 * Builds the IntentRouter for one inbound message: who may run an agent, which post kind a reply is
 * ledgered as, and how a gated write is run inside its ChatOps approval context.
 */

import type { ChatopsAgentInvoker } from "../../agent-runs/agent-chatops-invoke.ts";
import {
  CONFIRM_UNSUPPORTED_REASON,
  HITL_REQUIRED,
  type ToolExecutor,
} from "../../engine/executor.ts";
import type { AuditSink } from "../../engine/types.ts";
import { EXTERNAL_AGENT_NAMES } from "../../ipc/agents-rpc.ts";
import { resolveChannelBinding, resolveOwner } from "../../policy/chatops-policy.ts";
import type { EnforcedPolicy } from "../../policy/policy-gate.ts";
import { truncateBrief } from "../brief-truncate.ts";
import { runWithChatopsApprovalContext } from "../chatops-request-context.ts";
import type { ChatopsIdentityMapper, ScimMatch } from "../identity-mapper.ts";
import { IntentRouter } from "../intent-router.ts";
import type { ReplyDispatcher } from "../reply-dispatcher.ts";
import type { ChatMessage } from "../types.ts";
import {
  CHATOPS_AGENT_BRIEF_MAX_BYTES,
  CHATOPS_CONFIRM_UNSUPPORTED_REPLY,
  clampGlossaryLimitForChat,
} from "./chat-limits.ts";

export interface RouterFactoryDeps {
  readonly agentInvoker: ChatopsAgentInvoker;
  readonly askEngine: (query: string, namespace: string) => Promise<string>;
  readonly chatopsPolicy: () => EnforcedPolicy["chatops"];
  readonly mapper: ChatopsIdentityMapper;
  readonly findScimByEmail: (email: string) => ScimMatch | undefined;
  readonly executor: ToolExecutor;
  /** Each channel's live approval card: cleared once the gated write it belonged to has run. */
  readonly pendingCardByChannel: Map<string, string>;
  readonly replyDispatcher: ReplyDispatcher;
  readonly agentBriefDispatcher: ReplyDispatcher;
  readonly audit: AuditSink;
  readonly nowMs: () => number;
}

export function chatopsRouterFactory(deps: RouterFactoryDeps): (msg: ChatMessage) => IntentRouter {
  const {
    agentInvoker,
    askEngine,
    chatopsPolicy,
    mapper,
    executor,
    pendingCardByChannel,
    replyDispatcher,
    agentBriefDispatcher,
    nowMs,
  } = deps;
  const knownActions = HITL_REQUIRED;

  const routerFor = (msg: ChatMessage): IntentRouter => {
    // Set by `runAgent` below on a successful brief, consumed by `reply` immediately after —
    // IntentRouter always calls `deps.reply(result.markdown)` for an ok agent result, and that
    // single reply is what must go out through `agentBriefDispatcher` (→ `posts.agentBrief`)
    // rather than the generic `replyDispatcher` (→ `posts.reply`) every other kind uses, so the
    // ledger records ONE row with `method='chatops.agentBrief'` (never two: one 'chatops.reply'
    // plus one 'chatops.agentBrief' for the same text). A bare boolean, not the markdown itself —
    // `reply` posts its OWN `text` argument, never a value stashed here, so a future edit that
    // decorates `result.markdown` before replying can never see the wrapper silently post a stale
    // copy. Scoped to this `routerFor(msg)` closure, which is built fresh per inbound message, so
    // concurrent messages never share this flag.
    let isAgentBrief = false;

    return new IntentRouter({
      knownActions,
      // The thirteen externally-exposed agents (`EXTERNAL_AGENT_NAMES`, derived — never hand-listed)
      // are permitted for every mapped identity; the executor/HITL gate governs writes, not this
      // set, and every agent here is read-only by construction (nimbus-agent-patterns).
      permittedAgents: new Set(EXTERNAL_AGENT_NAMES),
      runAgent: async (agent, params) => {
        // FIX 2: clamp glossary's `limit` before dispatch, so the forced-fit path in
        // `truncateBrief` below is the rare case, not the routine one.
        const result = await agentInvoker(agent, clampGlossaryLimitForChat(agent, params));
        if (!result.ok) return result;
        // Truncation to a platform byte cap is boot wiring's job (Task 9), not the router's or
        // the invoker's — see `IntentRouterDeps.runAgent`'s doc comment.
        const markdown = truncateBrief(result.markdown, agent, CHATOPS_AGENT_BRIEF_MAX_BYTES);
        isAgentBrief = true;
        return { ok: true, markdown };
      },
      resolveBinding: (channelId) => resolveChannelBinding(chatopsPolicy(), channelId),
      resolveIdentity: (platform, userId) => mapper.resolve(platform, userId),
      resolveOwner: (resource) => resolveOwner(chatopsPolicy(), resource),
      ownerExternalIdFor: (email) => {
        const scim = deps.findScimByEmail(email);
        return scim?.active === true ? scim.externalId : undefined;
      },
      askEngine: (query, namespace) => askEngine(query, namespace),
      runGatedWrite: (actionType, args, owner, requesterExternalId, originatingChannelId) =>
        runWithChatopsApprovalContext(
          {
            ownerEmail: owner.email,
            ownerExternalId: owner.externalId,
            originatingChannelId,
            requesterExternalId,
            actionLabel: `${actionType} ${JSON.stringify(args)}`,
          },
          async () => {
            const result = await executor.execute({ type: actionType, payload: { ...args } });
            pendingCardByChannel.delete(originatingChannelId);
            // A Wave 4 write needs a typed confirmation this channel cannot collect: say so once,
            // through the router's own reply (the reply dispatcher, a server-derived target: I23).
            if (result.status === "rejected" && result.reason === CONFIRM_UNSUPPORTED_REASON) {
              return { approved: false, message: CHATOPS_CONFIRM_UNSUPPORTED_REPLY };
            }
            return { approved: result.status === "ok" };
          },
        ),
      reply: async (text) => {
        const target = {
          kind: "originating" as const,
          platform: msg.platform,
          channelId: msg.channelId,
        };
        if (isAgentBrief) {
          isAgentBrief = false;
          await agentBriefDispatcher.send(target, text);
          return;
        }
        await replyDispatcher.send(target, text);
      },
      auditRefusal: (reason, detail, channelId) =>
        deps.audit.recordAudit({
          actionType: "chatops.refusal",
          hitlStatus: "not_required",
          actionJson: JSON.stringify({ reason, detail, channelId }),
          timestamp: nowMs(),
        }),
    });
  };

  return routerFor;
}
