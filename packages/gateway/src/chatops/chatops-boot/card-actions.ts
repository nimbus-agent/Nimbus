/**
 * What a person can do to a live approval card: a text verdict in the channel, the Slack modal
 * interaction and the Teams form submit. The typed confirmation text is passed on unread.
 */

import type { buildLedgeredConfirmModal } from "../../egress/chatops-egress.ts";
import type { ApprovalPresenter } from "../approval-presenter.ts";
import { normalizeChatText } from "../command-parser.ts";
import { slackConfirmView } from "../confirm-card.ts";
import type { ChatopsIdentityMapper } from "../identity-mapper.ts";
import type { ReplyDispatcher } from "../reply-dispatcher.ts";
import type { SlackInteractive } from "../transport/slack-socket-adapter.ts";
import type { TeamsConfirmSubmit } from "../transport/teams-webhook-adapter.ts";
import type { ChatMessage } from "../types.ts";
import { CHATOPS_CONFIRM_USE_FORM_REPLY } from "./chat-limits.ts";

export interface CardActionDeps {
  readonly mapper: ChatopsIdentityMapper;
  readonly presenter: ApprovalPresenter;
  readonly replyDispatcher: ReplyDispatcher;
  readonly pendingCardByChannel: Map<string, string>;
  readonly confirmModal: ReturnType<typeof buildLedgeredConfirmModal>;
  readonly nowMs: () => number;
  readonly log: (msg: string) => void;
  readonly logError: (fields: Readonly<Record<string, unknown>>, msg: string) => void;
}

export interface CardActions {
  /** True when the message was a verdict on a live card (never then routed as a command). */
  handleTextVerdict(msg: ChatMessage): Promise<boolean>;
  handleSlackInteractive(i: SlackInteractive): Promise<void>;
  handleTeamsConfirmSubmit(s: TeamsConfirmSubmit): Promise<void>;
}

export function chatopsCardActions(deps: CardActionDeps): CardActions {
  const {
    mapper,
    presenter,
    replyDispatcher,
    pendingCardByChannel,
    confirmModal,
    nowMs,
    logError,
  } = deps;

  /**
   * A text `reject` on a type-to-confirm card, from its owner, rejects it; a text `approve`
   * never approves and never spends the card (the typed text comes only from the form).
   */
  const handleConfirmCardText = async (
    msg: ChatMessage,
    requestId: string,
    verdict: "approve" | "reject",
  ): Promise<void> => {
    const idr = await mapper.resolve(msg.platform, msg.userId);
    if (idr.kind !== "mapped") return;
    if (verdict === "approve") {
      await replyDispatcher.send(
        { kind: "originating", platform: msg.platform, channelId: msg.channelId },
        CHATOPS_CONFIRM_USE_FORM_REPLY,
      );
      return;
    }
    const resolved = presenter.resolveClick({
      requestId,
      approverExternalId: idr.identity.externalId,
      approved: false,
    });
    if (resolved) pendingCardByChannel.delete(msg.channelId);
  };

  /**
   * A text verdict on a plain card. Resolve the clicker identity; an unmapped reply never spends
   * the card. A mapped non-owner click resolves it, and the executor's I20 check refuses to honor it.
   */
  const handlePlainCardText = async (
    msg: ChatMessage,
    requestId: string,
    verdict: "approve" | "reject",
  ): Promise<void> => {
    const idr = await mapper.resolve(msg.platform, msg.userId);
    if (idr.kind !== "mapped") return;
    pendingCardByChannel.delete(msg.channelId);
    presenter.resolveClick({
      requestId,
      approverExternalId: idr.identity.externalId,
      approved: verdict === "approve",
    });
  };

  /** Returns true when the message was a verdict on a live card (never then routed as a command). */
  const handleTextVerdict = async (msg: ChatMessage): Promise<boolean> => {
    const normalized = normalizeChatText(msg.text).toLowerCase();
    if (normalized !== "approve" && normalized !== "reject") return false;
    const requestId = pendingCardByChannel.get(msg.channelId);
    if (requestId === undefined) return false;
    if (presenter.pendingKind(requestId) === "confirm") {
      await handleConfirmCardText(msg, requestId, normalized);
    } else {
      await handlePlainCardText(msg, requestId, normalized);
    }
    return true;
  };

  /**
   * Typed-confirmation interactions (Phase 9.7 D0c). An interactive frame has no reply surface, so
   * every failure is contained here and logged, never rethrown: the card stays live and the owner
   * can try again. The identity is resolved at every step; nothing here reads the typed text.
   */
  const handleSlackInteractive = async (i: SlackInteractive): Promise<void> => {
    try {
      if (i.kind === "open") {
        // Opened before any identity lookup: Slack's trigger_id lives 3 s, and each connector call
        // here is a fresh spawn. The modal shows only what the card shows; the submit is owner-only.
        const details = presenter.resolveConfirmOpen({ requestId: i.requestId });
        if (details === undefined) return;
        const startedMs = nowMs();
        await confirmModal(
          details.channelId,
          i.triggerId,
          slackConfirmView({
            requestId: i.requestId,
            label: details.label,
            confirmText: details.confirmText,
          }),
        );
        deps.log(`chatops: confirmation modal opened in ${nowMs() - startedMs} ms`);
        return;
      }
      const idr = await mapper.resolve("slack", i.userId);
      if (idr.kind !== "mapped") return;
      const externalId = idr.identity.externalId;
      presenter.resolveConfirmSubmit({
        requestId: i.requestId,
        approverExternalId: externalId,
        approved: i.kind === "submit",
        typed: i.kind === "submit" ? i.typed : undefined,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logError(
        {
          interaction: i.kind,
          reason: message.includes("missing_scope") ? "missing_scope" : "failed",
          err,
        },
        "chatops: Slack confirmation interaction failed — the card stays live",
      );
    }
  };
  const handleTeamsConfirmSubmit = async (s: TeamsConfirmSubmit): Promise<void> => {
    try {
      const idr = await mapper.resolve("teams", s.userId);
      if (idr.kind !== "mapped") return;
      presenter.resolveConfirmSubmit({
        requestId: s.requestId,
        approverExternalId: idr.identity.externalId,
        approved: s.approved,
        typed: s.typed,
      });
    } catch (err) {
      logError({ interaction: "teams-submit", err }, "chatops: Teams confirmation submit failed");
    }
  };

  return { handleTextVerdict, handleSlackInteractive, handleTeamsConfirmSubmit };
}
