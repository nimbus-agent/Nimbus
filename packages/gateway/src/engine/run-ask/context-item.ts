import type { AsOfState } from "../../index/item-history-at.ts";
import { parseJsonObject } from "../../util/json-object.ts";
import { cleanContextText, itemState } from "../item-state.ts";

export const LOCAL_CONTEXT_PREVIEW_MAX_CHARS = 900;

export type LocalContextItem = {
  sourceId: string;
  rank: number;
  service: string;
  indexedType: string;
  title: string;
  preview?: string;
  url?: string;
  /**
   * When it was opened, merged, resolved, by that word. Only times known to be the thing's and not the
   * sync's (`item-times.ts`). Never on a point-in-time turn.
   */
  times?: Readonly<Record<string, string>>;
  /**
   * The author's display name. Only when the answer cannot leave the machine, and never an email
   * (`item-kinds.ts` `contextAuthor`). Never on a point-in-time turn.
   */
  author?: string;
  /** Who a ticket is assigned to, or `nobody`; under the rule of `author` (`assignees.ts`). Absent when unknown. */
  assignee?: string;
  /** What the source says it is now (`open`, `In Review`); absent when unknown, and on a point-in-time turn. */
  state?: string;
  /** Present only on a point-in-time turn: the tracked state keys at that instant. */
  asOf?: AsOfState;
};

export function clipContextText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars - 3)}...`;
}

/** A row read straight from `item`, as the context item a search result becomes. */
export function formatStoredItem(row: {
  readonly id: string;
  readonly service: string;
  readonly type: string;
  readonly title: string;
  readonly body_preview: string | null;
  readonly url: string | null;
  readonly metadata: string | null;
}): Omit<LocalContextItem, "rank"> {
  const preview = cleanContextText(row.body_preview ?? "");
  const url = cleanContextText(row.url ?? "");
  return {
    sourceId: row.id,
    service: row.service,
    indexedType: row.type,
    title: cleanContextText(row.title),
    ...itemState(row.type, parseJsonObject(row.metadata) ?? undefined),
    ...(preview === ""
      ? {}
      : { preview: clipContextText(preview, LOCAL_CONTEXT_PREVIEW_MAX_CHARS) }),
    ...(url === "" ? {} : { url }),
  };
}
