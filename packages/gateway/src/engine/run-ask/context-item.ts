import type { AsOfState } from "../../index/item-history-at.ts";
import { parseJsonObject } from "../../util/json-object.ts";

const STATE_MAX_CHARS = 40;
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
   * The item's own time, as an ISO instant. Only for items whose stored time is known to be the
   * thing's and not the sync's (`item-kinds.ts` `contextDate`). Never on a point-in-time turn.
   */
  date?: string;
  /**
   * The author's display name. Only when the answer cannot leave the machine, and never an email
   * (`item-kinds.ts` `contextAuthor`). Never on a point-in-time turn.
   */
  author?: string;
  /** What the source says it is now (`open`, `In Review`); absent when unknown, and on a point-in-time turn. */
  state?: string;
  /** Present only on a point-in-time turn: the tracked state keys at that instant. */
  asOf?: AsOfState;
};

export function cleanContextText(text: string): string {
  return text.replaceAll(/\s+/g, " ").trim();
}

export function clipContextText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars - 3)}...`;
}

/**
 * An item's state in the source's own words. Nothing else of the metadata reaches the model. An issue or a pull request
 * whose state was never stored says so: left out, the model takes it for whatever the question asks about.
 */
export function itemState(
  type: string,
  metadata: Readonly<Record<string, unknown>> | undefined,
): { readonly state?: string } {
  // lane-census: scope=pr
  const inForge = metadata?.["state"];
  // lane-census: scope=issue service=jira,linear,wiz
  const stored = inForge ?? metadata?.["status"];
  const state = typeof stored === "string" ? cleanContextText(stored) : "";
  if (state === "" || state.length > STATE_MAX_CHARS) {
    return type === "issue" || type === "pr" ? { state: "unknown" } : {};
  }
  // lane-census: scope=pr service=github
  const draft = metadata?.["draft"] === true;
  return { state: state === "open" && draft ? "open (draft)" : state };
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
