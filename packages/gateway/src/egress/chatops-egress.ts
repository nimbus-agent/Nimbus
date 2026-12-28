import type { Database } from "bun:sqlite";

import { hashChannelId } from "../chatops/channel-salt.ts";
import { toWireText } from "../chatops/escape-outbound.ts";
import type { ChatCard, ChatPlatform } from "../chatops/types.ts";
import { caughtHoneytoken, HoneytokenBlockedError } from "../honeytoken/report.ts";
import { assertNotPanicLatched, type PanicLatch } from "../panic/panic-latch.ts";
import { appendEgressEntry } from "./egress-ledger.ts";
import { redactEgressSummary } from "./egress-record.ts";
import { EgressAppendFailedError } from "./model-egress.ts";

/** Which consumer is posting. Bound at CONSTRUCTION, never passed per call. */
export type ChatPostKind =
  | "reply"
  | "approvalCard"
  | "agentBrief"
  | "pushedBrief"
  | "watcherNotice";

export type ChatPost = (
  platform: ChatPlatform,
  channelId: string,
  text: string,
  card?: ChatCard,
) => Promise<void>;

/** The unledgered `views.open` call (`chatops/transport/connector-post.ts`). */
export type RawConfirmModalOpen = (triggerId: string, view: object) => Promise<void>;

/** The ledgered modal open: the channel only names the ledger row's hashed source. */
export type ConfirmModalOpen = (
  channelId: string,
  triggerId: string,
  view: object,
) => Promise<void>;

const METHOD_FOR: Readonly<Record<ChatPostKind, string>> = Object.freeze({
  reply: "chatops.reply",
  approvalCard: "chatops.approvalCard",
  agentBrief: "chatops.agentBrief",
  pushedBrief: "chatops.pushedBrief",
  watcherNotice: "chatops.watcherNotice",
});

/**
 * The I29 `chatops`-class appender, and the only one.
 *
 * Before this, NO chat post was ledgered: the reply path is
 * `ReplyDispatcher` -> `buildConnectorPost` -> an ephemeral bot-credentialed connector spawn,
 * which never reaches the executor's `connectors.dispatch` chokepoint. The gap was also
 * UNDISCLOSED — I29 named no chatops class — so `nimbus prove` reported zero over windows in which
 * an answer synthesized from the private index was posted to Slack's servers.
 *
 * A DECORATOR at construction, like `wrapLedgeredProvider` / `wrapLedgeredEmbedder`, so it covers
 * every consumer including ones written later without any of them cooperating.
 *
 * ONE FACTORY, N FUNCTIONS, rather than one wrapper. The wrapped signature carries no indication
 * of WHICH consumer is calling, so a single wrapper could not derive `method` without sniffing the
 * text — fragile and wrong. An optional `kind?` argument would fix that by conceding the property:
 * the value would become caller-supplied AND omittable, so a consumer that forgot it would be
 * silently mis-attributed. Binding the kind at the one wiring site that already knows which
 * consumer it is building keeps `method` server-derived. `Record<ChatPostKind, ChatPost>` is total,
 * so a new kind does not compile until it is wired.
 *
 * The caller must pass `buildConnectorPost(...)` DIRECTLY as `raw` and never bind it to a name —
 * an unwrapped `post` in scope is a bypass waiting for the next consumer. D17 enforces this.
 *
 * `panicLatch` (I23, `nimbus panic`): the one gate every ChatOps post shares. Once the gateway's
 * latch is tripped, every post refuses with `panic_latched` BEFORE its ledger row and before the
 * connector is reached — the bot credentials may be on a stolen laptop. Absent means never tripped.
 */
export function buildLedgeredChatPosts(
  db: Database,
  raw: ChatPost,
  saltB64: string,
  now: () => number = Date.now,
  panicLatch?: PanicLatch,
): Readonly<Record<ChatPostKind, ChatPost>> {
  const wrap = (kind: ChatPostKind): ChatPost => {
    return async (platform, channelId, text, card): Promise<void> => {
      assertNotPanicLatched(panicLatch);
      // Escaped HERE, before the append: the row must count the bytes that actually leave, and
      // this is the one decorator every post passes through (D17).
      const wire = toWireText(platform, text);
      if (caughtHoneytoken([text, card], "chat", METHOD_FOR[kind]))
        throw new HoneytokenBlockedError(); // I69
      try {
        appendEgressEntry(db, {
          timestamp: now(),
          sourceType: "chatops",
          // Salted hash, never the id: a channel id names a group of PEOPLE, and this table is
          // append-only with a HITL-gated prune as its only mutation path.
          sourceId: hashChannelId(saltB64, channelId),
          destination: platform,
          method: METHOD_FOR[kind],
          // Byte length only. Never the text — the ledger proves what left, it does not keep a
          // second copy of it.
          payloadSummary: redactEgressSummary({
            bytes:
              Buffer.byteLength(wire, "utf8") +
              (card === undefined ? 0 : Buffer.byteLength(JSON.stringify(card), "utf8")),
          }),
          hitlStatus: "not_required",
          resultStatus: "authorized",
        });
      } catch (err) {
        // Diagnostic context only (never security-relevant): `handleMessage`
        // (`chatops/chatops-boot/message-handler.ts`) catches this at the message seam and logs
        // it at `error` per design §13.1 — naming the
        // kind and the UNHASHED channel id (the log is not the ledger; different retention, and
        // an operator debugging a boot log needs the id, not its hash) without having to guess
        // which of the several posts a message can trigger actually failed.
        throw new EgressAppendFailedError(err, {
          chatopsPostKind: kind,
          chatopsChannelId: channelId,
        });
      }
      await (card === undefined
        ? raw(platform, channelId, wire)
        : raw(platform, channelId, wire, card));
    };
  };

  return Object.freeze({
    reply: wrap("reply"),
    approvalCard: wrap("approvalCard"),
    agentBrief: wrap("agentBrief"),
    pushedBrief: wrap("pushedBrief"),
    watcherNotice: wrap("watcherNotice"),
  });
}

/**
 * The I29 `chatops`-class appender for the typed-confirmation modal open (Phase 9.7 D0c): one row
 * (`chatops.confirmModal`, destination `slack`, the salted hash of the card's channel, the serialised
 * view's byte length) BEFORE the `views.open` call, and a failed append aborts the open. The caller
 * passes `buildConnectorViewsOpen(...)` DIRECTLY as `raw`, never bound to a name (static D17).
 * A tripped `panicLatch` refuses the open with `panic_latched` before the row (as the posts above).
 */
export function buildLedgeredConfirmModal(
  db: Database,
  raw: RawConfirmModalOpen,
  saltB64: string,
  now: () => number = Date.now,
  panicLatch?: PanicLatch,
): ConfirmModalOpen {
  return async (channelId, triggerId, view): Promise<void> => {
    assertNotPanicLatched(panicLatch);
    if (caughtHoneytoken(view, "chat", "chatops.confirmModal")) throw new HoneytokenBlockedError(); // I69
    try {
      appendEgressEntry(db, {
        timestamp: now(),
        sourceType: "chatops",
        sourceId: hashChannelId(saltB64, channelId),
        destination: "slack",
        method: "chatops.confirmModal",
        payloadSummary: redactEgressSummary({
          bytes: Buffer.byteLength(JSON.stringify(view), "utf8"),
        }),
        hitlStatus: "not_required",
        resultStatus: "authorized",
      });
    } catch (err) {
      throw new EgressAppendFailedError(err, {
        chatopsPostKind: "confirmModal",
        chatopsChannelId: channelId,
      });
    }
    await raw(triggerId, view);
  };
}
