// packages/gateway/src/connectors/connector-writes/model-write-refusals.ts
// The door's destination refusals for the model's connector writes (Phase 9.7 B, rulings F3/F4 and
// the owner's 2026-11-05 rulings OR1/OR2): the model may not post to a channel Nimbus ChatOps
// listens on, may not post a message or comment that notifies a whole channel, group or team (a
// broadcast mention), and may not write to the Nimbus knowledge base (the tribal-capture
// destination; its own gate is the only writer, I25). Pure: the ChatOps bindings and the KB config
// are passed in, and nothing here reaches the network, so a destination that cannot be PROVEN
// distinct from a configured one is refused (fail closed).
//
// `messagingDestinationRefusal` (ChatOps, broadcast mentions, GitLab quick actions and, since B2,
// GitLab scoped labels; it covers issue titles, bodies and descriptions too; since B3r remote
// content in drafts, pages, notes and Drive markup files, and since B3w in sent Outlook mail,
// Teams HTML and GitHub, GitLab and Linear Markdown; since B4a also the calendar event-time
// and iCloud event-text checks) is the ONE function
// both the model door and the agent door call. The KB-target refusal (`knowledgeBaseRefusal`,
// one module-private implementation) runs on both doors too since B3 (owner ruling OR-B3-1), and
// covers every page row: Notion page create, update, block append and comment; Confluence page
// create, update, append and comment. Since AD3b (the act door's own `actDoorRefusal` is deleted)
// an agent's proposal gets the model door's `modelWriteRefusal` and the executor's before-state
// guards (the Linear assignee guard, the KB-child guards), never a separate act-door rule set.
//
// KB-target bounds (stated): a Confluence create in the KB space with no parent is not refused
// (the parent alone decides); a comment on, or a Notion page created under, a page INSIDE the KB is
// not refused by this rule (owner ruling OR-B3-3 names updates and appends only, which the KB-child
// guard covers; a grandchild only where that guard says so).
//
// The order of the checks reads here; what each one looks for is in `model-write-refusals/`: the ChatOps and
// knowledge-base destinations in `destination-refusals.ts`, the mentions, quick actions and scoped labels in
// `text-scan-refusals.ts`, remote content in `remote-content-refusals.ts`.
//
// These modules name only model-offerable write rows; the gate-confined post and KB tools stay
// named only inside their own gates (D17/D19).

import type { Database } from "bun:sqlite";
import { containsStandIn, STAND_IN_REFUSAL } from "../../guard/stand-ins.ts";
import type { ChatopsPolicy } from "../../policy/types.ts";
import { calendarRefusal } from "./calendar-refusals.ts";
import { commitModelRefusal } from "./commit-paths.ts";
import { deployModelRefusal } from "./deploy-refusals.ts";
import { iacModelRefusal } from "./iac-limits.ts";
import { k8sModelRefusal } from "./k8s-manifest.ts";
import { azureAssigneeRefusal } from "./model-write-refusals/azure-assignee.ts";
import {
  CHATOPS_POST_ROWS,
  isKnowledgeBaseCapableRow,
  refusesChatopsPost,
  refusesConfluence,
  refusesNotion,
  refusesSlackDm,
  SLACK_DM_ROW,
} from "./model-write-refusals/destination-refusals.ts";
import { ownLookup } from "./model-write-refusals/own-lookup.ts";
import { remoteContentRefusal } from "./model-write-refusals/remote-content-refusals.ts";
import {
  refusesBroadcast,
  refusesGitlabQuickAction,
  refusesGitlabScopedLabel,
} from "./model-write-refusals/text-scan-refusals.ts";
import { nullOptionalFieldCheck } from "./null-optional-refusals.ts";
import type { TribalKbConfig } from "./types.ts";

export const CHATOPS_CHANNEL_REFUSAL =
  "the model cannot post to a channel Nimbus ChatOps listens on";
export const KNOWLEDGE_BASE_REFUSAL =
  "the model cannot write to the Nimbus knowledge base; use the capture flow";
/** The refusal when the `[tribal]` configuration cannot be read, so the KB cannot be told apart. */
export const KNOWLEDGE_BASE_UNREADABLE_REFUSAL =
  "the Nimbus knowledge-base configuration could not be read, so this page write is refused";
/**
 * OR-B3-3 (R11): an update or append to a page whose parent is the KB destination. The model door
 * enforces it with the four page readers' KB-child guard (`knowledge.ts`), from the page's
 * current parent read at call time; fixed, echoes nothing.
 */
export const KNOWLEDGE_BASE_CHILD_REFUSAL =
  "the model cannot change a page in the Nimbus knowledge base; use the capture flow";
export const BROADCAST_MENTION_REFUSAL =
  "the model cannot post a message that notifies a whole channel, group or team; rephrase without the broadcast mention";
/**
 * OR-B2-3: a Linear `assigneeId` on update replaces the one assignee, so the model may set it only
 * while the issue is unassigned. The model door enforces it with the `linear_issue_update` row's
 * before-state guard (`tickets.ts`, proven unassigned at call time); fixed, echoes nothing.
 */
export const LINEAR_ASSIGNEE_REFUSAL =
  "the model can assign a Linear issue only while it is unassigned; ask the owner to reassign it";
export const GITLAB_QUICK_ACTION_REFUSAL =
  "GitLab quick actions (lines starting with /) are not allowed in model-written GitLab text; rephrase without them";
export const GITLAB_SCOPED_LABEL_REFUSAL =
  "the model cannot add a GitLab scoped label (key::value): it replaces the label with the same key; ask the owner to add it";

// Null optional fields and the calendar checks (B4a): `null-optional-refusals.ts` and
// `calendar-refusals.ts` (moved out, unchanged).
export {
  CALENDAR_TEXT_REFUSAL,
  CALENDAR_TIME_REFUSAL,
  calendarTimeIsExplicit,
} from "./calendar-refusals.ts";

export {
  canonicalNotionId,
  isChatopsDestinationRow,
  isKnowledgeBaseCapableRow,
} from "./model-write-refusals/destination-refusals.ts";
export {
  driveMarkupFormats,
  REMOTE_CONTENT_REFUSAL,
  remoteContentScannedKeys,
  remoteContentScannedRows,
} from "./model-write-refusals/remote-content-refusals.ts";
export {
  type BroadcastService,
  broadcastMentionIn,
  gitlabQuickActionIn,
  gitlabScopedLabelIn,
  quickActionTextKeys,
  scannedTextKeys,
  scopedLabelKeys,
} from "./model-write-refusals/text-scan-refusals.ts";
export { nullOptionalFieldRefusal, nullRefusedOptionalKeys } from "./null-optional-refusals.ts";
// `TribalKbConfig` lives in `./types.ts` (a before-state guard reads it, B3); re-exported for importers.
export type { TribalKbConfig } from "./types.ts";

export interface RefusalContext {
  /** The ChatOps bindings of the LIVE enforced policy; `undefined` means "cannot tell". */
  readonly chatops: ChatopsPolicy | undefined;
  readonly kb: TribalKbConfig | undefined;
  /** The local index, for whom a ticket may be assigned to; without it nobody can be. */
  readonly index?: Database | undefined;
}

/** F3: the ChatOps-channel check for a ChatOps-platform row; `undefined` for any other row. */
function chatopsRefusal(
  toolId: string,
  input: Readonly<Record<string, unknown>>,
  chatops: ChatopsPolicy | undefined,
): string | undefined {
  if (toolId === SLACK_DM_ROW) {
    if (chatops === undefined) return CHATOPS_CHANNEL_REFUSAL;
    return refusesSlackDm(chatops) ? CHATOPS_CHANNEL_REFUSAL : undefined;
  }
  const post = ownLookup(CHATOPS_POST_ROWS, toolId);
  if (post === undefined) return undefined;
  // No readable policy: the ChatOps channels cannot be ruled out.
  if (chatops === undefined) return CHATOPS_CHANNEL_REFUSAL;
  const dest = Object.hasOwn(input, post.key) ? input[post.key] : undefined;
  return refusesChatopsPost(chatops, post.platform, dest) ? CHATOPS_CHANNEL_REFUSAL : undefined;
}

/**
 * The ONE messaging-destination check both doors call (OR1 + OR2, and B2's OR-B2-2): the ChatOps
 * channel first (so a post to a ChatOps channel that also carries a mention reports the ChatOps
 * reason), then the broadcast mention, then a GitLab quick action, then a GitLab scoped label, then
 * (B3r, B3w) remote content in a draft, page, note, markup file, sent Outlook mail, Teams HTML
 * message, or GitHub, GitLab or Linear Markdown body (and a security triage note), then (B4a) the
 * null optional-field check of the calendar and Drive creates, then the calendar checks (time
 * before text). It covers message and comment text, (B2) issue titles, bodies and descriptions,
 * (B3r) the bodies of drafts, pages, notes and Drive markup files, (B3w) sent Outlook mail, Teams
 * HTML and forge Markdown, and (B4a) calendar event times, iCloud event text and attendees, and
 * null optional fields. A fixed text that echoes nothing of the input, or `undefined`.
 */
export function messagingDestinationRefusal(
  toolId: string,
  input: Readonly<Record<string, unknown>>,
  ctx: { readonly chatops: ChatopsPolicy | undefined },
): string | undefined {
  const chatops = chatopsRefusal(toolId, input, ctx.chatops);
  if (chatops !== undefined) return chatops;
  if (refusesBroadcast(toolId, input)) return BROADCAST_MENTION_REFUSAL;
  if (refusesGitlabQuickAction(toolId, input)) return GITLAB_QUICK_ACTION_REFUSAL;
  if (refusesGitlabScopedLabel(toolId, input)) return GITLAB_SCOPED_LABEL_REFUSAL;
  const remote = remoteContentRefusal(toolId, input);
  if (remote !== undefined) return remote;
  return nullOptionalFieldCheck(toolId, input) ?? calendarRefusal(toolId, input);
}

/**
 * F4 / I25: the KB-target refusal, the ONE implementation both doors call (`modelWriteRefusal`):
 * {@link KNOWLEDGE_BASE_REFUSAL} when a KB-capable key of `toolId` names (or cannot be proven
 * distinct from) the configured KB destination; `undefined` when no KB is configured.
 */
function knowledgeBaseRefusal(
  toolId: string,
  input: Readonly<Record<string, unknown>>,
  kb: TribalKbConfig | undefined,
): string | undefined {
  if (kb === undefined) return undefined;
  // An unreadable `[tribal]` section is not an absent one: refuse every KB-capable row.
  if (kb.unreadable === true) {
    return isKnowledgeBaseCapableRow(toolId) ? KNOWLEDGE_BASE_UNREADABLE_REFUSAL : undefined;
  }
  if (refusesNotion(toolId, input, kb) || refusesConfluence(toolId, input, kb)) {
    return KNOWLEDGE_BASE_REFUSAL;
  }
  return undefined;
}

/**
 * The fixed refusal for a MODEL write to `toolId` with `input`, or `undefined` to allow it: the
 * messaging check, the knowledge-base target check, then a customer-data stand-in (I67). (A page
 * update or append under the KB is refused later, by its reader's KB-child guard, from the page's
 * current parent.)
 */
export function modelWriteRefusal(
  toolId: string,
  input: Readonly<Record<string, unknown>>,
  ctx: RefusalContext,
): string | undefined {
  const messaging = messagingDestinationRefusal(toolId, input, { chatops: ctx.chatops });
  if (messaging !== undefined) return messaging;
  // D1c (owner ruling 1): a commit touching a CI, workflow, hook or review-rule file, or carrying
  // credential-looking text. Outside origins only (the model and the agent door, which run this
  // function since AD3b): the owner's own doors are not restricted.
  const commit = commitModelRefusal(toolId, input);
  if (commit !== undefined) return commit;
  // D2: a CloudFormation deploy asking for an IAM capability. Outside origins only.
  const iac = iacModelRefusal(toolId, input);
  if (iac !== undefined) return iac;
  // D3a (OR-D3-6): RBAC kinds and privileged or host-access settings in a model-written manifest.
  // Outside origins only.
  if (toolId === "k8s_manifest_apply") {
    const k8s = k8sModelRefusal(input);
    if (k8s !== undefined) return k8s;
  }
  // D3b (OR-D3-1..3): a Netlify build with neither or both of branch and production, and a
  // Firebase distribute to tester emails. Outside origins only.
  const deploy = deployModelRefusal(toolId, input);
  if (deploy !== undefined) return deploy;
  const assignee = azureAssigneeRefusal(toolId, input, ctx.index);
  if (assignee !== undefined) return assignee;
  const kb = knowledgeBaseRefusal(toolId, input, ctx.kb);
  // I67, last so a rule that refuses where it reads keeps its own refusal: a stand-in never goes out.
  return kb ?? (containsStandIn(input) ? STAND_IN_REFUSAL : undefined);
}
