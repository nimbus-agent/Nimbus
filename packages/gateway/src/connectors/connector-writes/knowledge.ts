// packages/gateway/src/connectors/connector-writes/knowledge.ts

import {
  selectConfluenceAppendTail,
  selectConfluencePageIdentity,
  selectConfluenceReplaceHead,
} from "./knowledge/confluence-readers.ts";
import {
  CONFLUENCE_KB_CHILD_GUARD,
  NOTION_KB_CHILD_GUARD,
} from "./knowledge/knowledge-base-guards.ts";
import {
  selectNotionFirstBlocks,
  selectNotionNamedProperties,
  selectNotionPageIdentity,
  selectNotionParent,
} from "./knowledge/notion-readers.ts";
import { selectObsidianDailyNote } from "./knowledge/obsidian-reader.ts";
import { type ConnectorWriteRow, row, textField, withBefore, withPreview } from "./types.ts";

export {
  selectConfluenceAppendTail,
  selectConfluencePageIdentity,
  selectConfluenceReplaceHead,
} from "./knowledge/confluence-readers.ts";
export {
  confluenceKbChildAllowed,
  notionKbChildAllowed,
} from "./knowledge/knowledge-base-guards.ts";
export {
  NOTION_BEFORE_BLOCKS_MAX,
  NOTION_BEFORE_PROPERTIES_MAX,
  selectNotionFirstBlocks,
  selectNotionNamedProperties,
  selectNotionPageIdentity,
  selectNotionParent,
} from "./knowledge/notion-readers.ts";
export { selectObsidianDailyNote } from "./knowledge/obsidian-reader.ts";

export const KNOWLEDGE_ROWS: readonly ConnectorWriteRow[] = [
  // The connector sends the title only (no body), under `titlePropertyName` (default "title").
  // The before names the parent page (its title).
  withBefore(
    withPreview(row("notion_page_create", "notion.page.create", "mesh", 2), {
      target: "{parentPageId}",
      summary: "Create a Notion page under page {parentPageId}",
      fields: [
        textField("title", "Title"),
        textField("titlePropertyName", "Title property", "title"),
      ],
    }),
    {
      tool: "notion_page_get",
      argKeys: ["parentPageId"],
      args: (input) => ({ pageId: input["parentPageId"] }),
      select: selectNotionParent,
    },
  ),
  // PATCH replaces each named property; the JSON is sent as is (shown as text, never rendered).
  // The before shows the current value of each property the write names (capped).
  withBefore(
    withPreview(row("notion_page_update", "notion.page.update", "mesh", 2), {
      target: "{pageId}",
      summary: "Update properties of Notion page {pageId}",
      fields: [
        textField(
          "propertiesJson",
          "Properties to set (Notion property JSON, sent as is; each named property is replaced)",
        ),
      ],
    }),
    {
      tool: "notion_page_get",
      // `propertiesJson` is read by the selection (which properties), never sent to the read.
      argKeys: ["pageId", "propertiesJson"],
      args: (input) => ({ pageId: input["pageId"] }),
      select: selectNotionNamedProperties,
      guard: NOTION_KB_CHILD_GUARD,
    },
  ),
  // The blocks are appended after the last child; the JSON is sent as is.
  // The before shows the page's first blocks (at most five, capped). A `parentBlockId` that is a
  // block, not a page, makes the page GET fail: `unavailable (failed)` (stated bound).
  withBefore(
    withPreview(row("notion_block_append", "notion.block.append", "mesh", 2), {
      target: "{parentBlockId}",
      summary: "Append blocks to the end of Notion page or block {parentBlockId}",
      fields: [textField("childrenJson", "Blocks to append (Notion block JSON, sent as is)")],
    }),
    {
      tool: "notion_page_get",
      argKeys: ["parentBlockId"],
      args: (input) => ({ pageId: input["parentBlockId"] }),
      select: selectNotionFirstBlocks,
      guard: NOTION_KB_CHILD_GUARD,
    },
  ),
  // The connector keeps only `text.slice(0, 2000)`; the label says so (the preview shows it all).
  withBefore(
    withPreview(row("notion_comment_create", "notion.comment.create", "mesh", 2), {
      target: "{pageId}",
      summary: "Start a comment thread on Notion page {pageId}",
      fields: [textField("text", "Comment (Notion keeps only the first 2,000 characters)")],
    }),
    {
      tool: "notion_page_get",
      argKeys: ["pageId"],
      args: (input) => ({ pageId: input["pageId"] }),
      select: selectNotionPageIdentity,
    },
  ),
  // `ancestors` is sent only when a parent is given.
  withPreview(row("confluence_page_create", "confluence.page.create", "mesh", 2), {
    target: "{spaceKey}",
    summary: "Create a Confluence page in space {spaceKey}",
    fields: [
      textField("title", "Title"),
      textField("parentPageId", "Parent page", "(not set: no parent page is sent)"),
      textField("storageHtml", "Body (Confluence storage HTML, sent as is)"),
    ],
  }),
  // A PUT at version `versionNumber + 1`: replaces the title and the WHOLE body.
  // The before shows the version check, the current length and the start of the current body.
  withBefore(
    withPreview(row("confluence_page_update", "confluence.page.update", "mesh", 2), {
      target: "{pageId}",
      summary: "Replace the title and the whole body of Confluence page {pageId}",
      fields: [
        textField("versionNumber", "Expected current version (the write saves the next one)"),
        textField("title", "New title"),
        textField(
          "storageHtml",
          "New body (Confluence storage HTML, sent as is; replaces everything on the page)",
        ),
      ],
    }),
    {
      tool: "confluence_page_get",
      // `versionNumber` is read by the selection (the version check), never sent to the read.
      argKeys: ["pageId", "versionNumber"],
      args: (input) => ({ pageId: input["pageId"] }),
      select: selectConfluenceReplaceHead,
      guard: CONFLUENCE_KB_CHILD_GUARD,
    },
  ),
  withBefore(
    withPreview(row("confluence_comment_add", "confluence.comment.add", "mesh", 2), {
      target: "{pageId}",
      summary: "Add a footer comment to Confluence page {pageId}",
      fields: [textField("storageHtml", "Comment (Confluence storage HTML, sent as is)")],
    }),
    {
      tool: "confluence_page_get",
      argKeys: ["pageId"],
      args: (input) => ({ pageId: input["pageId"] }),
      select: selectConfluencePageIdentity,
    },
  ),
  // The connector GETs the page and PUTs the old body plus the new (re-reading once on a 409).
  // One read (the owner brief): the before shows the end of the current body, where it lands.
  withBefore(
    withPreview(row("confluence_page_append", "confluence.page.append", "mesh", 2), {
      target: "{pageId}",
      summary: "Append to the end of Confluence page {pageId}, keeping everything already on it",
      fields: [textField("storageHtml", "Appended content (Confluence storage HTML, sent as is)")],
    }),
    {
      tool: "confluence_page_get",
      argKeys: ["pageId"],
      args: (input) => ({ pageId: input["pageId"] }),
      select: selectConfluenceAppendTail,
      guard: CONFLUENCE_KB_CHILD_GUARD,
    },
  ),
  withBefore(
    withPreview(row("obsidian_append_to_daily_note", "obsidian.note.append", "mesh", 2), {
      target: "{vault_id}",
      summary:
        "Append to the daily note in Obsidian vault {vault_id}; nothing already in the note is changed",
      fields: [
        textField("vault_id", "Vault (id or folder)"),
        textField("date_iso", "Daily note date", "(not set: today's date in UTC)"),
        textField("content", "Text appended (Markdown, sent as is)"),
      ],
    }),
    {
      tool: "obsidian_daily_note_get",
      argKeys: ["vault_id", "date_iso"],
      args: (input) => {
        const out: Record<string, unknown> = { vault_id: input["vault_id"] };
        if (typeof input["date_iso"] === "string") out["date_iso"] = input["date_iso"];
        return out;
      },
      select: selectObsidianDailyNote,
    },
  ),
];
