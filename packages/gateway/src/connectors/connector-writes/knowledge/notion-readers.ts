// The before-state readers of the Notion page writes.

import { beforeReplyJson, excerptHead, stringAt } from "../before-select.ts";
import type { BeforeStateField } from "../types.ts";
import { ownRecord } from "./reply-record.ts";

/**
 * The page title from `notion_page_get` (`{ page, blockChildren }`): the joined `plain_text` of the
 * first `page.properties` entry whose `type` is `title`. Throws when there is none.
 */
function notionPageTitle(j: unknown): string {
  const props = ownRecord(ownRecord(j, "page"), "properties");
  for (const key of Object.keys(props ?? {})) {
    const prop = ownRecord(props, key);
    if (stringAt(prop, ["type"]) !== "title") continue;
    const parts: unknown =
      prop !== undefined && Object.hasOwn(prop, "title") ? prop["title"] : undefined;
    if (!Array.isArray(parts)) break;
    const title = parts.map((p: unknown) => stringAt(p, ["plain_text"]) ?? "").join("");
    // An empty title names nothing: the prompt reads `unavailable (failed)`, not `Title: ""`.
    if (title !== "") return title;
    break;
  }
  throw new Error("before reply: no Notion page title");
}

/**
 * Notion `notion_page_get` (before-state, spec 5.4), for a comment: the page title, never its
 * blocks (the B3 page selectors below show a capped excerpt; the comment readers show none).
 */
export function selectNotionPageIdentity(reply: unknown): readonly BeforeStateField[] {
  return [{ label: "Title", value: notionPageTitle(beforeReplyJson(reply)) }];
}

// ---------------------------------------------------------------------------------------------
// B3 page selectors (plan R3/R4; owner brief: a page update or append may show a BOUNDED excerpt
// of the current content). Every value goes through `excerptHead` or `excerptTail`, so each is at
// most BEFORE_EXCERPT_MAX_CHARS (1,000) code points plus a fixed marker, titles and names
// included; a Notion before shows at most NOTION_BEFORE_BLOCKS_MAX blocks, and every selector
// returns well under BEFORE_STATE_MAX_FIELDS fields by construction. The runner sanitises every
// value (`sanitisePreviewText`) and caps the reply at 4 MiB (`beforeReplyJson`). A selector that
// needs the write's input reads it FIRST, so the selection probe sees every key it reads.
// ---------------------------------------------------------------------------------------------

/** A Notion before shows at most this many of the page's first blocks. */
export const NOTION_BEFORE_BLOCKS_MAX = 5;

/** A Notion update's before shows the current value of at most this many named properties. */
export const NOTION_BEFORE_PROPERTIES_MAX = 10;

/** One Notion block line is at most this many code points (plus the marker). */
const NOTION_BLOCK_LINE_MAX = 200;

/** A property name in a label is at most this many code points (plus the marker). */
const NOTION_PROPERTY_NAME_MAX = 100;

/**
 * The block types whose `rich_text` the excerpt reads (review fix 3). Any other block (a divider,
 * an image, an embed, a child page) shows its type only; its content is never read.
 */
const NOTION_TEXT_BLOCK_TYPES: ReadonlySet<string> = new Set([
  "paragraph",
  "heading_1",
  "heading_2",
  "heading_3",
  "bulleted_list_item",
  "numbered_list_item",
  "to_do",
  "quote",
  "callout",
  "toggle",
]);

/** Notion `notion_page_get`, for a page created under it: the parent page's title. */
export function selectNotionParent(reply: unknown): readonly BeforeStateField[] {
  return [{ label: "Parent title", value: excerptHead(notionPageTitle(beforeReplyJson(reply))) }];
}

/** `{ type, text }` of one block: `text` is the joined `rich_text` of a known text block, else "". */
function notionBlockLine(block: unknown): { readonly type: string; readonly text: string } {
  const type = stringAt(block, ["type"]) ?? "(unknown block)";
  if (!NOTION_TEXT_BLOCK_TYPES.has(type)) return { type, text: "" };
  const body = ownRecord(block, type);
  const rich: unknown =
    body !== undefined && Object.hasOwn(body, "rich_text") ? body["rich_text"] : [];
  const text = Array.isArray(rich)
    ? (rich as unknown[]).map((r) => stringAt(r, ["plain_text"]) ?? "").join("")
    : "";
  return { type, text };
}

/**
 * Notion `notion_page_get`, for a block append: the title, then the page's first
 * {@link NOTION_BEFORE_BLOCKS_MAX} blocks (`Block N: <type>: <text>`, or `<type>` for a block with
 * no text, each capped at 200 code points). `Blocks: (no text)` when none of them is a text block
 * with text (an empty page too); `More blocks` when the page has more (`has_more`, or more than
 * five came back). The append goes after the LAST block, which is not shown when there are more.
 * A `blockChildren.results` that is not an array throws (`unavailable (failed)`).
 */
export function selectNotionFirstBlocks(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const title = notionPageTitle(j);
  const children = ownRecord(j, "blockChildren");
  const results: unknown =
    children !== undefined && Object.hasOwn(children, "results") ? children["results"] : undefined;
  if (!Array.isArray(results)) throw new Error("before reply: no Notion block list");
  const blocks = results as unknown[];
  const out: BeforeStateField[] = [{ label: "Title", value: excerptHead(title) }];
  let anyText = false;
  for (const [i, block] of blocks.slice(0, NOTION_BEFORE_BLOCKS_MAX).entries()) {
    const line = notionBlockLine(block);
    if (line.text !== "") anyText = true;
    const value = line.text === "" ? line.type : `${line.type}: ${line.text}`;
    out.push({ label: `Block ${String(i + 1)}`, value: excerptHead(value, NOTION_BLOCK_LINE_MAX) });
  }
  if (!anyText) out.push({ label: "Blocks", value: "(no text)" });
  if (children?.["has_more"] === true || blocks.length > NOTION_BEFORE_BLOCKS_MAX) {
    out.push({
      label: "More blocks",
      value: "yes, not shown (the append goes after the last block)",
    });
  }
  return out;
}

/** The own keys of `propertiesJson` when it parses to a plain object, else `undefined`. */
function namedProperties(raw: unknown): string[] | undefined {
  if (typeof raw !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  return Object.keys(parsed);
}

/** The compact JSON of a Notion property value without its `id` key. */
function notionPropertyJson(prop: Record<string, unknown>): string {
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(prop)) {
    if (k !== "id") copy[k] = v;
  }
  return JSON.stringify(copy);
}

/**
 * Notion `notion_page_get`, for a property update: the title, then for each property the write
 * names (the own keys of `propertiesJson`, in its order, at most
 * {@link NOTION_BEFORE_PROPERTIES_MAX}) its current value as compact JSON without `id`, or
 * `(not on the page)`; more names give one `Other properties named` count. A `propertiesJson`
 * that is not a JSON object gives the title alone (the write fails upstream).
 */
export function selectNotionNamedProperties(
  reply: unknown,
  picked: Readonly<Record<string, unknown>>,
): readonly BeforeStateField[] {
  const names = namedProperties(picked["propertiesJson"]);
  const j = beforeReplyJson(reply);
  const out: BeforeStateField[] = [{ label: "Title", value: excerptHead(notionPageTitle(j)) }];
  if (names === undefined) return out;
  const props = ownRecord(ownRecord(j, "page"), "properties");
  for (const name of names.slice(0, NOTION_BEFORE_PROPERTIES_MAX)) {
    const prop = ownRecord(props, name);
    out.push({
      label: `Current ${excerptHead(name, NOTION_PROPERTY_NAME_MAX)}`,
      value: prop === undefined ? "(not on the page)" : excerptHead(notionPropertyJson(prop)),
    });
  }
  const more = names.length - NOTION_BEFORE_PROPERTIES_MAX;
  if (more > 0) {
    out.push({ label: "Other properties named", value: `${String(more)} more not shown` });
  }
  return out;
}
