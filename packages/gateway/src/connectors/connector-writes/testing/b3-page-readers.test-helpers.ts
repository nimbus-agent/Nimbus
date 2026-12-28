import { createBeforeStateRunner } from "../../../engine/before-state.ts";
import { serviceOf } from "../../../engine/service-of.ts";
import type { PlannedAction } from "../../../engine/types.ts";
import { mcpClientToolKey } from "../../lazy-mesh/tool-map.ts";
import { CONNECTOR_WRITE_ROWS } from "../index.ts";
import type { BeforeStateField, ConnectorWriteBeforeState, ConnectorWriteRow } from "../types.ts";

export const ESC = String.fromCodePoint(0x1b);
export const RLO = String.fromCodePoint(0x202e);
export const ASTRAL = String.fromCodePoint(0x1f600);

/** An MCP CallToolResult, the shape the mesh dispatcher returns as is. */
export const mcp = (data: unknown) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });

export const NOTION_ID = "0123abcd0123abcd0123abcd0123abcd";

export function confluenceReply(body: string | null = "<p>x</p>"): Record<string, unknown> {
  return {
    id: "123",
    title: "Runbook",
    space: { key: "ENG" },
    version: { number: 7 },
    ...(body === null ? {} : { body: { storage: { value: body } } }),
  };
}

export function realRow(toolId: string): ConnectorWriteRow {
  const r = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === toolId);
  if (r === undefined) throw new Error(`no row ${toolId}`);
  return r;
}

export function writeAction(toolId: string, input: Record<string, unknown>): PlannedAction {
  const r = realRow(toolId);
  return {
    type: r.actionType,
    origin: "model",
    payload: { mcpToolId: mcpClientToolKey(serviceOf(r.actionType), toolId), input },
  };
}

export async function runReal(toolId: string, input: Record<string, unknown>, reply: unknown) {
  const seen: PlannedAction[] = [];
  // No KB configured: the KB-child guard does not apply (its own tests are below).
  const out = await createBeforeStateRunner({ guardContext: () => ({ kb: undefined }) }).read(
    writeAction(toolId, input),
    {
      gate: async () => "proceed",
      dispatch: async (a) => {
        seen.push(a);
        return reply;
      },
    },
  );
  return { out, seen };
}

export function okFields(out: unknown): readonly BeforeStateField[] {
  const o = out as ConnectorWriteBeforeState | undefined;
  if (o?.status !== "ok") throw new Error(`expected ok, got ${JSON.stringify(out)}`);
  return o.fields;
}

export const pick = (o: Record<string, unknown>): Readonly<Record<string, unknown>> =>
  Object.freeze(Object.assign(Object.create(null) as Record<string, unknown>, o));

/** The value with a head or tail marker removed; what is left is the shown content. */
export function contentOf(value: string): string {
  return value
    .replace(/ \(\d+ more characters not shown\)$/, "")
    .replace(/^\(\d+ earlier characters not shown\) /, "");
}

export const INPUTS = {
  notion_page_create: { parentPageId: NOTION_ID, title: "New" },
  notion_page_update: {
    pageId: NOTION_ID,
    propertiesJson: '{"Status":{"select":{"name":"Done"}}}',
  },
  notion_block_append: { parentBlockId: NOTION_ID, childrenJson: "[]" },
  confluence_page_update: { pageId: "123", versionNumber: 7, title: "T", storageHtml: "<p>y</p>" },
  confluence_page_append: { pageId: "123", storageHtml: "<p>z</p>" },
} as const;
