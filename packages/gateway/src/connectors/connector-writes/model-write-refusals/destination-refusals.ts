// Which rows post to a ChatOps platform or can name a knowledge-base page, and whether a given destination
// must be refused. `../model-write-refusals.ts` runs these checks in its own order and holds their fixed texts.

import type { ChatopsPolicy } from "../../../policy/types.ts";
import { ownValue } from "../../../util/json-object.ts";
import { canonicalDestination, isSlackId, isTeamsThreadId } from "../chatops-destination.ts";
import type { TribalKbConfig } from "../types.ts";

type Platform = "slack" | "teams";

/** Which input key names the destination of each ChatOps-platform post row. */
export const CHATOPS_POST_ROWS: Readonly<Record<string, { platform: Platform; key: string }>> = {
  slack_message_post: { platform: "slack", key: "channel" },
  teams_message_post: { platform: "teams", key: "channelId" },
  teams_message_post_chat: { platform: "teams", key: "chatId" },
};

/** The Slack DM row: its destination is `user_ids`, never a channel (see `refusesSlackDm`). */
export const SLACK_DM_ROW = "slack_message_post_dm";

/** Which input keys of each Notion / Confluence row can name a KB page or database. */
const NOTION_KB_KEYS: Readonly<Record<string, readonly string[]>> = {
  notion_page_create: ["parentPageId"],
  notion_page_update: ["pageId"],
  notion_block_append: ["parentBlockId"],
  notion_comment_create: ["pageId"],
};
const CONFLUENCE_KB_KEYS: Readonly<Record<string, readonly string[]>> = {
  confluence_page_create: ["parentPageId"],
  confluence_page_update: ["pageId"],
  confluence_comment_add: ["pageId"],
  confluence_page_append: ["pageId"],
};

/** The platform a configured ChatOps entry belongs to, or `undefined` when its shape cannot say. */
function platformOf(entry: string): Platform | undefined {
  if (isSlackId(entry)) return "slack";
  if (isTeamsThreadId(entry) || /^[a-z0-9]+:/i.test(entry)) return "teams";
  return undefined;
}

/** Every channel the ChatOps policy binds (listened on) or posts notifications to, canonical. */
function chatopsEntries(chatops: ChatopsPolicy): string[] {
  const out: string[] = [];
  const add = (raw: string): void => {
    const c = canonicalDestination(raw);
    out.push(c ?? raw);
  };
  for (const [channelId, binding] of chatops.channels) {
    add(channelId);
    for (const n of binding.notify) add(n);
  }
  return out;
}

/**
 * F3: whether a model post to `rawDestination` on `platform` must be refused. Refused when it
 * matches (case-insensitively, after canonicalisation) a configured entry, and also whenever it
 * cannot be proven NOT to be one: ChatOps has an entry for this platform (or one whose platform its
 * shape cannot tell) and the destination is not an id this gateway can compare without a network
 * call (a Slack channel NAME, an undecodable value, a non-string), or an entry is a name that a
 * Slack id might resolve to.
 */
/** The configured ChatOps entries that may belong to `platform` (its own, or shape-unknown). */
function entriesFor(chatops: ChatopsPolicy, platform: Platform): string[] {
  return chatopsEntries(chatops).filter((e) => {
    const p = platformOf(e);
    return p === undefined || p === platform;
  });
}

export function refusesChatopsPost(
  chatops: ChatopsPolicy,
  platform: Platform,
  rawDestination: unknown,
): boolean {
  const relevant = entriesFor(chatops, platform);
  if (relevant.length === 0) return false;
  if (typeof rawDestination !== "string") return true;
  const dest = canonicalDestination(rawDestination);
  if (dest === undefined || dest === "") return true;
  const lowered = dest.toLowerCase();
  if (relevant.some((e) => e.toLowerCase() === lowered)) return true;
  // An entry whose platform its shape cannot tell may be a channel NAME the destination id
  // resolves to, and a Teams entry that is not a `19:` thread (a personal `a:` conversation) has
  // no Graph spelling to compare; telling either apart needs the network.
  const unmappable = (e: string): boolean => {
    const p = platformOf(e);
    return p === undefined || (p === "teams" && !isTeamsThreadId(e));
  };
  if (relevant.some(unmappable)) return true;
  return platform === "slack" ? !isSlackId(dest) : !isTeamsThreadId(dest);
}

/**
 * F3 (Slack DM): a DM to the ChatOps bot is a ChatOps destination. Telling the bot apart from the
 * `user_ids` would need the bot's own user id, which this gateway learns only from Slack (no
 * ChatOps config or boot state holds it offline), so EVERY model DM is refused while ChatOps has a
 * Slack entry (or one whose platform its shape cannot tell). Without one, the DM is allowed.
 */
export function refusesSlackDm(chatops: ChatopsPolicy): boolean {
  return entriesFor(chatops, "slack").length > 0;
}

/** Notion ids compare lower-case without hyphens; a value CONTAINING the id (a URL) matches too. */
export function canonicalNotionId(s: string): string {
  return s.trim().toLowerCase().replaceAll("-", "");
}

/** F4 (Notion): any KB-capable key naming the KB database (a non-string value is refused). */
export function refusesNotion(
  toolId: string,
  input: Readonly<Record<string, unknown>>,
  kb: TribalKbConfig,
): boolean {
  const keys = ownValue(NOTION_KB_KEYS, toolId);
  const db = kb.notion?.databaseId;
  if (keys === undefined || db === undefined) return false;
  const target = canonicalNotionId(db);
  if (target === "") return false;
  return keys.some((k) => {
    const v = input[k];
    if (v === undefined) return false;
    return typeof v !== "string" || canonicalNotionId(v).includes(target);
  });
}

const CANONICAL_PAGE_ID = /^[1-9]\d*$/;

/** F4 (Confluence): a KB-capable key naming the KB parent page, compared as trimmed strings. */
export function refusesConfluence(
  toolId: string,
  input: Readonly<Record<string, unknown>>,
  kb: TribalKbConfig,
): boolean {
  const keys = ownValue(CONFLUENCE_KB_KEYS, toolId);
  const parent = kb.confluence?.parentPageId.trim();
  if (keys === undefined || parent === undefined || parent === "") return false;
  return keys.some((k) => {
    const v = input[k];
    if (v === undefined) return false;
    // A page create in the KB space under the KB parent is covered: the parent alone decides.
    // A value that is not a canonical page id ("0"+id, a URL) cannot be proven distinct: refused.
    if (typeof v !== "string") return true;
    const t = v.trim();
    return !CANONICAL_PAGE_ID.test(t) || t === parent;
  });
}

/** Whether `toolId` is a ChatOps-platform post row (its refusal text is the ChatOps one). */
export function isChatopsDestinationRow(toolId: string): boolean {
  return toolId === SLACK_DM_ROW || ownValue(CHATOPS_POST_ROWS, toolId) !== undefined;
}

/**
 * Whether `toolId` is a Notion or Confluence row whose input can name a knowledge-base page or
 * database (it is checked by the F4 refusal). Read-only; the completeness test reads it so a new
 * model-offerable Notion/Confluence row cannot be offered without coverage.
 */
export function isKnowledgeBaseCapableRow(toolId: string): boolean {
  return (
    ownValue(NOTION_KB_KEYS, toolId) !== undefined ||
    ownValue(CONFLUENCE_KB_KEYS, toolId) !== undefined
  );
}
