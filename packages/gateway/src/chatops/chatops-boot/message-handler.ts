/**
 * The one path an inbound chat message takes: observers, then a card verdict, then an intercepted
 * command, then the router. Failures that are anticipated and posted nothing are contained here.
 */

import { EgressAppendFailedError } from "../../egress/model-egress.ts";
import { PANIC_LATCHED } from "../../panic/panic-latch.ts";
import type { IntentRouter } from "../intent-router.ts";
import type { ChatMessage, ChatPlatform } from "../types.ts";

export interface MessageHandlerDeps {
  readonly lastPlatformByChannel: Map<string, ChatPlatform>;
  readonly onInboundMessage: ((m: ChatMessage) => Promise<void>) | undefined;
  readonly interceptCommand: ((m: ChatMessage) => Promise<boolean>) | undefined;
  readonly handleTextVerdict: (msg: ChatMessage) => Promise<boolean>;
  readonly routerFor: (msg: ChatMessage) => IntentRouter;
  readonly logError: (fields: Readonly<Record<string, unknown>>, msg: string) => void;
}

export function chatopsMessageHandler(
  deps: MessageHandlerDeps,
): (msg: ChatMessage) => Promise<void> {
  const { lastPlatformByChannel, handleTextVerdict, routerFor, logError } = deps;

  const handleMessageInner = async (msg: ChatMessage): Promise<void> => {
    lastPlatformByChannel.set(msg.channelId, msg.platform);
    // Slice 6c fan-out: every inbound message (addressed or ambient) flows to the tribal
    // watcher first. It swallows its own errors, so this never breaks the command path.
    if (deps.onInboundMessage !== undefined) await deps.onInboundMessage(msg);
    if (await handleTextVerdict(msg)) return;
    // Ambient (non-addressed) messages are tribal-only — never routed as a command. Today all
    // delivered messages were @-mentions (addressedToBot=true), so this preserves behavior.
    if (!msg.addressedToBot) return;
    // Slice 6c: a special command (e.g. `tribal capture <id>`) is intercepted before the router.
    if (deps.interceptCommand !== undefined && (await deps.interceptCommand(msg))) return;
    await routerFor(msg).handle(msg);
  };

  /**
   * Design §13.1: a failed egress-ledger append (e.g. the index DB is locked mid-reindex,
   * read-only, or full) must not take the whole gateway down. Structurally nothing was posted —
   * `buildLedgeredChatPosts` appends before it ever calls the raw post — so containing this here
   * loses nothing that was going to be said in-channel; it only stops an unhandled rejection from
   * reaching `platform/exit-diagnostics.ts`'s `unhandledRejection` handler and exiting the process
   * (`ReplyDispatcher.send` → `IntentRouter.handle` → here → `ChatopsService` → `host.exit(1)`).
   * ONLY `EgressAppendFailedError` is caught — every other error (a bad command parse, a connector
   * failure, a bug) still propagates and still crashes loudly: this seam contains named,
   * anticipated failures only (that one and a `panic_latched` refusal), not errors in general.
   */
  const handleMessage = async (msg: ChatMessage): Promise<void> => {
    try {
      await handleMessageInner(msg);
    } catch (err) {
      // I23: a reply the panic latch refused (a message in flight when panic ran) sent nothing.
      if (err instanceof Error && err.message === PANIC_LATCHED) return;
      if (!(err instanceof EgressAppendFailedError)) throw err;
      const postKind = err.context?.["chatopsPostKind"];
      const channelId = err.context?.["chatopsChannelId"] ?? msg.channelId;
      logError(
        {
          channelId, // unhashed on purpose — this is the log, not the ledger (§13.1)
          postKind: typeof postKind === "string" ? postKind : "unknown",
          platform: msg.platform,
          err,
        },
        "chatops: outbound post blocked — egress ledger append failed, nothing was posted",
      );
    }
  };

  return handleMessage;
}
