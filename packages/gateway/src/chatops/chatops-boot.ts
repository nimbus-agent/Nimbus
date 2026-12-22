import type { Database } from "bun:sqlite";
import type { ChatopsAgentInvoker } from "../agent-runs/agent-chatops-invoke.ts";
import type { NimbusChatopsToml } from "../config/nimbus-toml.ts";
import { PINNED_CHANNEL_RE } from "../config/watcher-chatops-toml.ts";
import { buildLedgeredChatPosts, buildLedgeredConfirmModal } from "../egress/chatops-egress.ts";
import type { EgressSink } from "../egress/egress-ledger.ts";
import { HITL_REQUIRED, ToolExecutor } from "../engine/executor.ts";
import type {
  ApprovalAnswer,
  AuditSink,
  ConnectorDispatcher,
  ConsentChannel,
} from "../engine/types.ts";
import { EXTERNAL_AGENT_NAMES } from "../ipc/agents-rpc.ts";
import type { ChatopsRpcCtx } from "../ipc/chatops-rpc.ts";
import { ConsentDisconnectedError } from "../ipc/consent.ts";
import type { TeamsEventsSurface } from "../ipc/http-write-routes.ts";
import type { EnforcedPolicy } from "../policy/policy-gate.ts";
import { isHitlRequiredByPolicy } from "../policy/quorum-override.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { ApprovalPresenter } from "./approval-presenter.ts";
import { ensureChannelSalt } from "./channel-salt.ts";
import { chatopsCardActions } from "./chatops-boot/card-actions.ts";
import { chatopsMessageHandler } from "./chatops-boot/message-handler.ts";
import { chatopsRouterFactory } from "./chatops-boot/router-factory.ts";
import { emailFromUserInfo, unwrapToolResult } from "./chatops-boot/tool-result.ts";
import { chatopsTeamsSurface, chatopsTransports } from "./chatops-boot/transports.ts";
import { getChatopsApprovalContext } from "./chatops-request-context.ts";
import { ChatopsService, type ChatopsServiceDeps } from "./chatops-service.ts";
import type { RunChatopsTool } from "./chatops-tool-runner.ts";
import { parseCommand } from "./command-parser.ts";
import { ChatopsIdentityMapper, type ScimMatch } from "./identity-mapper.ts";
import { ReplyDispatcher } from "./reply-dispatcher.ts";
import { buildConnectorPost, buildConnectorViewsOpen } from "./transport/connector-post.ts";
import type { SocketLike } from "./transport/slack-socket-adapter.ts";
import type { ChatMessage, ChatPlatform, ReplyTarget } from "./types.ts";

export interface ChatopsBootDeps extends Pick<ChatopsServiceDeps, "panicLatch"> {
  readonly cfg: NimbusChatopsToml;
  /** I22: enforcement reads only the gate's EnforcedPolicy, never raw policy TOML. */
  readonly policyGate: { enforced(): EnforcedPolicy };
  /**
   * The owner's pinned watcher-notice channel id from `[watcher.chatops].channel` (I23 amendment).
   * Set ONLY by `platform/assemble.ts` from the boot-time config; never from a caller, a watcher, a
   * pack or IPC (static D17(d)). Re-validated here: an id that is not a Slack channel id is absent.
   */
  readonly watcherPinnedChannel?: string;
  /**
   * Whether this install is under an org policy (`PolicyGate.governanceIntended()`: a verified policy,
   * or a persisted policy or pinned org anchor that did not verify, so tampering never relaxes). The pin posts
   * under an active policy only when that policy lists it as a `notify` channel, even a policy that
   * declares no ChatOps channels at all. Absent means unknown, and unknown is governed (fail closed).
   */
  readonly orgPolicyActive?: () => boolean;
  /** Slice 3 identity seams (I18). Absent (identity disabled) → every user is unmapped. */
  readonly identity?: {
    readonly findScimByEmail: (email: string) => ScimMatch | undefined;
    readonly isOperatorValid: (issuer: string) => boolean;
  };
  /** Bot-credentialed connector tool invocation (chatops-tool-runner). */
  readonly runTool: RunChatopsTool;
  /** I29 `chatops` class: the ledger every outbound post is appended to. REQUIRED — a chatops
   *  boot that cannot ledger must not be constructible. */
  readonly db: Database;
  /** Holds the per-install channel-hash salt (`chatops.channel.salt`). */
  readonly vault: NimbusVault;
  readonly audit: AuditSink;
  /** Dispatches an approved action to the live connector mesh (same seam as the engine). */
  readonly dispatcher: ConnectorDispatcher;
  /**
   * I29 egress ledger: appends one row before every connector dispatch. This executor is
   * dispatch-capable (it reaches real connector actions via `deps.dispatcher`), so the sink is
   * REQUIRED — production wires a real one (`platform/assemble.ts`); a test opting out passes
   * `NULL_EGRESS_SINK` explicitly, so the choice is visible at the call site.
   */
  readonly egressSink: EgressSink;
  /** Bot Framework JWT validator (I18 verifier, aud === teamsBotAppId). Absent → the Teams
   *  events surface is NOT exposed (fail-closed). */
  readonly validateTeamsJwt?: TeamsEventsSurface["validateBotJwt"];
  readonly log: (msg: string) => void;
  /**
   * Design §13.1: a failed egress-ledger append on an outbound post must be LOUD in the gateway
   * log at `error` — nothing can be posted in-channel to say so, and no `degraded` marker (both
   * would be rows). Structured so the `Error` survives intact (#1393). Optional: falls back to `log`.
   */
  readonly logError?: (fields: Readonly<Record<string, unknown>>, msg: string) => void;
  readonly nowMs?: () => number;
  /** Test seams for the Slack Socket Mode adapter. */
  readonly socketFactory?: (url: string) => SocketLike;
  readonly scheduleReconnect?: (ms: number, fn: () => void) => () => void;
  /** Slice 6c: called for every inbound message (before routing). Never throws. */
  readonly onInboundMessage?: (m: ChatMessage) => Promise<void>;
  /**
   * Slice 6c: a chance to intercept an addressed message as a special command BEFORE the
   * IntentRouter (e.g. `tribal capture <id>`). Returns true if it handled the message (routing is
   * then skipped). Kept generic so chatops stays decoupled from the tribal subsystem.
   */
  readonly interceptCommand?: (m: ChatMessage) => Promise<boolean>;
}

export interface ChatopsBoot {
  readonly service: ChatopsService;
  readonly rpcCtx: ChatopsRpcCtx;
  /** Present only when `[chatops].teams_enabled`, a `teams_bot_app_id` is configured AND a JWT
   *  validator is wired — the I13 route stays 404 otherwise. */
  readonly teamsSurface: TeamsEventsSurface | undefined;
  /** Late-bind the engine read path (the engine agent is wired after assembly in index.ts). */
  bindAskEngine(fn: (query: string, namespace: string) => Promise<string>): void;
  /**
   * Late-bind the `agents.*` invoker (`buildChatopsAgentInvoker`): `ChatopsBootDeps` does not
   * carry the `LocalIndex`/`configDir`/`selfIdentity`/`SynthesisRouter` deps that invoker needs,
   * so `platform/assemble.ts`'s `bootChatopsAgentInvoker` wires it right after this boot
   * function returns, inside `assemblePlatformServices` (not after it, in `gateway-main.ts`,
   * where there was no federation-identity field to read, so `selfIdentity` was always omitted).
   * Unbound, `runAgent` falls back to a fail-closed stub (same shape as the pre-bind `askEngine`).
   */
  bindAgentInvoker(fn: ChatopsAgentInvoker): void;
  /** Late-bind the local-owner consent fallback (IPC consent exists after createIpcServer). */
  bindLocalConsent(fn: ConsentChannel["requestApproval"]): void;
  /**
   * Slice 6c: the I23 reply seam (server-derived `ReplyTarget` → connector post), reused by the
   * tribal watcher to post repeat-question suggestions. Still confined to D17's allowed post path.
   */
  replyTo(target: ReplyTarget, text: string): Promise<void>;
  /**
   * The on-call pushed brief's headline: posts to every policy `notify` channel of `namespace`
   * through `posts.pushedBrief` (ledgered, I29); resolves to the channel count (0 when none). The
   * destination is server-derived (I23): the caller names a namespace, never a channel.
   */
  postPushedBrief(namespace: string, text: string): Promise<number>;
  /**
   * The watcher notice (I23, I29): the same shape as `postPushedBrief`, ledgered as
   * `chatops.watcherNotice`. `platform/assemble.ts` binds it to the namespace the owner named in
   * `[watcher.chatops]`; the text is the fixed template of `automation/watcher-chat-notifier.ts`.
   * It resolves to the number of channels posted to (0 when the namespace has none) and rejects at
   * the first failing channel, so a resolve of N means all N were posted.
   */
  postWatcherNotice(namespace: string, text: string): Promise<number>;
  /**
   * The watcher notice to the owner's PINNED channel (I23 amendment, `[watcher.chatops].channel`).
   * It takes the text only: the channel is the `watcherPinnedChannel` this boot was built with, and
   * it posts only when the signed org policy does not govern ChatOps or lists that channel as a
   * `notify` channel (tighten-only, I22). Same ledgered kind as `postWatcherNotice`
   * (`chatops.watcherNotice`); resolves 0 when the pin is absent, invalid or refused by policy.
   */
  postWatcherNoticePinned(text: string): Promise<number>;
  /**
   * Slice 6c: the chatops owner-consent channel (the same I2 fallback the chatops executor uses),
   * exposed so an in-chat tribal capture routes its HITL approval to the LOCAL owner.
   */
  requestOwnerApproval(prompt: string, details?: Record<string, unknown>): Promise<ApprovalAnswer>;
  /**
   * Slice 6c: true if the sender resolves to a mapped (SCIM-enrolled) identity. An intercepted
   * command (e.g. in-chat tribal capture) consults this so an unenrolled user cannot trigger the
   * owner-HITL flow — mirroring the IntentRouter's unmapped-refusal, which the intercept bypasses.
   */
  isSenderMapped(platform: ChatPlatform, userId: string): Promise<boolean>;
  stop(): Promise<void>;
}

export {
  CHATOPS_AGENT_BRIEF_MAX_BYTES,
  CHATOPS_CONFIRM_UNSUPPORTED_REPLY,
  CHATOPS_CONFIRM_USE_FORM_REPLY,
  CHATOPS_GLOSSARY_LIST_LIMIT_MAX,
} from "./chatops-boot/chat-limits.ts";
export { emailFromUserInfo } from "./chatops-boot/tool-result.ts";

/**
 * Build the production ChatOps component graph (Phase 6 Slice 5 boot wiring; the deferred
 * follow-up of PR #559). Wires: transports → identity mapper (I18) → policy resolvers (I22) →
 * intent router → HITL gate (I2/I20 via a ChatOps-configured ToolExecutor whose
 * `delegation.requestRemote` is the approval presenter) → bounded reply surface (I23).
 */
export async function buildChatopsBoot(deps: ChatopsBootDeps): Promise<ChatopsBoot> {
  const { cfg, policyGate, identity, runTool } = deps;
  const nowMs = deps.nowMs ?? ((): number => Date.now());
  const logError =
    deps.logError ?? ((fields, msg): void => deps.log(`${msg} ${JSON.stringify(fields)}`));
  const chatopsPolicy = (): EnforcedPolicy["chatops"] => policyGate.enforced().chatops;

  let askEngine: (query: string, namespace: string) => Promise<string> = () =>
    Promise.resolve("Nimbus engine is not available yet — try again shortly.");
  let agentInvoker: ChatopsAgentInvoker = () =>
    Promise.resolve({ ok: false as const, detail: "Agent commands are not available yet." });
  let localConsent: ConsentChannel["requestApproval"] | undefined;

  // Server-side routing state: each channel's platform, the Bot Framework serviceUrl per Teams
  // conversation (replies target its regional endpoint), each channel's live approval card.
  const lastPlatformByChannel = new Map<string, ChatPlatform>();
  const teamsServiceUrlByConversation = new Map<string, string>();
  const pendingCardByChannel = new Map<string, string>();

  // I29 `chatops` class: every outbound post is ledgered before it leaves the machine. The raw
  // connector post is passed INLINE, never bound to a name — an unwrapped post in scope would be
  // a bypass waiting for the next consumer to reach for it (static D17 extension). I23: the panic
  // latch gates every post (and the modal open below) here, the one path they all share.
  const channelSalt = await ensureChannelSalt(deps.vault);
  const posts = buildLedgeredChatPosts(
    deps.db,
    buildConnectorPost(runTool, (conversationId) =>
      teamsServiceUrlByConversation.get(conversationId),
    ),
    channelSalt,
    Date.now,
    deps.panicLatch,
  );
  // I29: the typed-confirmation modal open is ledgered (`chatops.confirmModal`) before it leaves.
  const confirmModal = buildLedgeredConfirmModal(
    deps.db,
    buildConnectorViewsOpen(runTool), // raw `views.open` INLINE, never bound to a name (D17)
    channelSalt,
    Date.now,
    deps.panicLatch,
  );

  // Shared by both operational (non-HITL) reply dispatchers below -- I23 names
  // `ReplyDispatcher.send` as the SOLE post path for this class of post; an agent brief is
  // operational too, so it gets its own `ReplyDispatcher` instance (same server-derived
  // target-resolution rules) rather than a second, dispatcher-bypassing post helper.
  const notifyChannelsFor = (namespace: string): string[] => {
    const channels: string[] = [];
    for (const binding of chatopsPolicy().channels.values()) {
      if (binding.namespace !== namespace) continue;
      for (const ch of binding.notify) {
        if (!channels.includes(ch)) channels.push(ch);
      }
    }
    return channels;
  };
  const replyDispatcher = new ReplyDispatcher({ post: posts.reply, notifyChannelsFor });
  // I23: the agent-brief counterpart of `replyDispatcher` above -- posts through `posts.agentBrief`
  // (ledgered `chatops.agentBrief`, I29) instead of `posts.reply`, but is otherwise the exact same
  // dispatcher shape, so `routerFor`'s reply redirect (below) never has to bypass ReplyDispatcher
  // to change which post kind a reply ledgers as.
  const agentBriefDispatcher = new ReplyDispatcher({ post: posts.agentBrief, notifyChannelsFor });
  // I23: the pushed-brief counterpart. Same dispatcher shape, ledgered as `chatops.pushedBrief`.
  const pushedBriefDispatcher = new ReplyDispatcher({ post: posts.pushedBrief, notifyChannelsFor });
  // I23: the watcher-notice counterpart, ledgered as `chatops.watcherNotice`. I23 amendment: this
  // dispatcher alone may post to the owner's pinned channel. Tighten-only (I22): the pin stands on
  // its own only while NO signed org policy is active; once one is, or once any channel binding
  // exists, the pin posts only if that policy lists it as a `notify` channel. Read per post, so a
  // policy that arrives later applies at once. A Slack-less ChatOps never posts it (as `slack`).
  const pinnedChannel =
    deps.watcherPinnedChannel !== undefined &&
    PINNED_CHANNEL_RE.test(deps.watcherPinnedChannel) &&
    cfg.slackEnabled
      ? deps.watcherPinnedChannel
      : undefined;
  const pinnedChannelFor = (): readonly string[] => {
    if (pinnedChannel === undefined) return [];
    const bindings = chatopsPolicy().channels;
    const governed = deps.orgPolicyActive === undefined || deps.orgPolicyActive();
    if (!governed && bindings.size === 0) return [pinnedChannel];
    for (const binding of bindings.values()) {
      if (binding.notify.includes(pinnedChannel)) return [pinnedChannel];
    }
    return [];
  };
  const watcherNoticeDispatcher = new ReplyDispatcher({
    post: posts.watcherNotice,
    notifyChannelsFor,
    pinnedChannelFor,
  });

  const presenter: ApprovalPresenter = new ApprovalPresenter({
    post: async (channelId, text, card) => {
      // `requestApproval` registers the pending resolver and sets lastRequestId BEFORE posting,
      // so recording the live card here is race-free (see the resolve-race note in the presenter).
      const requestId = presenter.lastRequestId();
      pendingCardByChannel.set(channelId, requestId);
      try {
        const platform = lastPlatformByChannel.get(channelId) ?? "slack";
        await (card === undefined
          ? posts.approvalCard(platform, channelId, text)
          : posts.approvalCard(platform, channelId, text, card));
      } catch (err) {
        // The append-before-post ledger (I29 `chatops` class) failed, so nothing was posted — the
        // owner never saw a card. The pending entry must not outlive that failure, or a later
        // "approve" in this channel would resolve an approval card that was never shown (fail-
        // closed: only clear OUR entry, in case a newer request already replaced it).
        if (pendingCardByChannel.get(channelId) === requestId) {
          pendingCardByChannel.delete(channelId);
        }
        throw err;
      }
    },
    // No DM surface in scope (design §3.1): the card lands in the server-derived originating
    // channel; only the owner's identity-valid click is honored (I20).
    ownerChannelFor: () => getChatopsApprovalContext()?.originatingChannelId,
    platformFor: (channelId) => lastPlatformByChannel.get(channelId),
  });

  const mapper = new ChatopsIdentityMapper({
    lookupEmail: async (platform, userId) => {
      try {
        const raw =
          platform === "slack"
            ? await runTool("slack", "slack_user_info", { user: userId })
            : await runTool("teams", "teams_user_info", { userId });
        return emailFromUserInfo(platform, unwrapToolResult(raw));
      } catch (e) {
        deps.log(`chatops: ${platform} user lookup failed: ${e instanceof Error ? e.message : e}`);
        return undefined;
      }
    },
    findScimByEmail: (email) => identity?.findScimByEmail(email),
    isOperatorValid: (issuer) => identity?.isOperatorValid(issuer) ?? false,
    nowMs,
    ttlSeconds: cfg.identityCacheTtlSeconds,
  });

  // ChatOps-configured executor (I2: the real gate; I4: hitlStatus only from the gate). The I20
  // delegation seam treats the policy-resolved resource OWNER as the (sole) active delegate for
  // the current write — scoped per-request via AsyncLocalStorage. Fallback consent goes to the
  // local owner via the late-bound IPC consent channel; unbound → fail-closed reject.
  const consent: ConsentChannel = {
    requestApproval: (prompt, details) => {
      if (localConsent === undefined) {
        return Promise.reject(
          new ConsentDisconnectedError(
            "chatops: no local approver bound",
            "chatops local fallback unavailable",
          ),
        );
      }
      return localConsent(prompt, details);
    },
  };
  const executor = new ToolExecutor(
    consent,
    deps.audit,
    deps.dispatcher,
    {
      store: {
        activeDelegateePeer: () => getChatopsApprovalContext()?.ownerExternalId,
        activeDelegateFor: (_scopeKind, _scopeValue, peerId) => {
          const owner = getChatopsApprovalContext()?.ownerExternalId;
          return owner !== undefined && peerId === owner;
        },
      },
      isOperatorValid: () => {
        const ctx = getChatopsApprovalContext();
        if (ctx === undefined || identity === undefined) return false;
        const scim = identity.findScimByEmail(ctx.ownerEmail);
        if (!scim?.active) return false;
        return identity.isOperatorValid(scim.issuer);
      },
      requestRemote: () => presenter.requestApproval(),
      // SA1: a ChatOps answer is recorded as `remote`, not as a generic delegate.
      answerSource: "remote",
      // Phase 9.7 D0c: a Wave 4 write's typed text arrives from a Slack modal or a Teams card
      // input; the executor alone compares it (D41).
      requestRemoteConfirmed: (_actionType, confirmText) =>
        presenter.requestTypedApproval(confirmText),
    },
    // I29: a chatops-approved write dispatches a real connector action — an outbound event — so the
    // executor carries the egress sink (append-before-dispatch). `egressSink` is a REQUIRED dep
    // (see the doc comment on `ChatopsBootDeps.egressSink`) — production always wires a real sink
    // (assemble.ts); a caller that wants no ledger passes `NULL_EGRESS_SINK` explicitly.
    deps.egressSink,
    // I22: chatops already holds the same `policyGate` it reads `chatops` config from, so the
    // tighten-only HITL overlay comes straight off it. A signed `[policy.hitl] require` entry has
    // to bind here too — a chat-triggered action is the same executor path as a local one.
    { isHitlRequiredByPolicy: (t) => isHitlRequiredByPolicy(policyGate.enforced(), t) },
  );
  const knownActions = HITL_REQUIRED;
  const routerFor = chatopsRouterFactory({
    // Both are late-bound, so each call reads what is bound at that moment.
    agentInvoker: (agent, params) => agentInvoker(agent, params),
    askEngine: (query, namespace) => askEngine(query, namespace),
    chatopsPolicy,
    mapper,
    findScimByEmail: (email) => identity?.findScimByEmail(email),
    executor,
    pendingCardByChannel,
    replyDispatcher,
    agentBriefDispatcher,
    audit: deps.audit,
    nowMs,
  });
  const cardActions = chatopsCardActions({
    mapper,
    presenter,
    replyDispatcher,
    pendingCardByChannel,
    confirmModal,
    nowMs,
    log: deps.log,
    logError,
  });
  const handleMessage = chatopsMessageHandler({
    lastPlatformByChannel,
    onInboundMessage: deps.onInboundMessage,
    interceptCommand: deps.interceptCommand,
    handleTextVerdict: cardActions.handleTextVerdict,
    routerFor,
    logError,
  });
  const { transports, teamsAdapter } = chatopsTransports({
    cfg,
    runTool,
    socketFactory: deps.socketFactory,
    scheduleReconnect: deps.scheduleReconnect,
    handleSlackInteractive: cardActions.handleSlackInteractive,
    handleTeamsConfirmSubmit: cardActions.handleTeamsConfirmSubmit,
  });

  const service = new ChatopsService({
    enabled: cfg.enabled,
    transports,
    handleMessage,
    channelsForPlatform: () => chatopsPolicy().channels.size,
    testParse: (text) => parseCommand(text, knownActions, new Set(EXTERNAL_AGENT_NAMES)),
    nowMs,
    panicLatch: deps.panicLatch,
  });

  const teamsSurface = chatopsTeamsSurface({
    cfg,
    validateTeamsJwt: deps.validateTeamsJwt,
    teamsAdapter,
    serviceUrlByConversation: teamsServiceUrlByConversation,
  });

  return {
    service,
    rpcCtx: {
      status: () => service.status(),
      start: () => service.start(),
      stop: () => service.stop(),
      isRunning: () => service.isRunning(),
      testParse: (text) => service.testParse(text),
    },
    teamsSurface,
    bindAskEngine: (fn) => {
      askEngine = fn;
    },
    bindAgentInvoker: (fn) => {
      agentInvoker = fn;
    },
    bindLocalConsent: (fn) => {
      localConsent = fn;
    },
    replyTo: async (target, text) => {
      await replyDispatcher.send(target, text);
    },
    postPushedBrief: (namespace, text) =>
      pushedBriefDispatcher.send({ kind: "namespaceNotify", namespace }, text),
    // The dispatcher posts as slack, so a Teams-only ChatOps posts and ledgers nothing here.
    postWatcherNotice: (namespace, text) =>
      cfg.slackEnabled
        ? watcherNoticeDispatcher.send({ kind: "namespaceNotify", namespace }, text)
        : Promise.resolve(0),
    postWatcherNoticePinned: (text) =>
      watcherNoticeDispatcher.send({ kind: "watcherPinned" }, text),
    requestOwnerApproval: (prompt, details) => consent.requestApproval(prompt, details),
    isSenderMapped: async (platform, userId) =>
      (await mapper.resolve(platform, userId)).kind === "mapped",
    stop: () => service.stop(),
  };
}
