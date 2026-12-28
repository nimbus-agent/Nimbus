import type { RankedIndexItem } from "../../index/ranked-item.ts";
import { itemState } from "../item-state.ts";
import { speaksToAssistant } from "./assistant-phrases.ts";

/** What the answer's checks know of an item that the model was given. Of its text only the title, and that only when `warnTitle` is set. */
export interface GivenItem {
  readonly service: string;
  readonly type: string;
  /** The item's id at its source: `SHOP-12`, `acme/shop#101`. */
  readonly externalId: string;
  readonly urls: readonly string[];
  /** As the source calls it (`In Review`); `unknown` for an issue whose state was never stored. */
  readonly state?: string;
  /** Its title, when what the model saw of it speaks to an assistant (`assistant-phrases.ts`). */
  readonly warnTitle?: string;
}

const warning = (title: string, text: string): { warnTitle?: string } =>
  speaksToAssistant(text) ? { warnTitle: title } : {};

/** From an item of the indexed context; `sourceId` is its primary key, `<service>:<id at the source>`. */
export function givenContextItem(item: {
  readonly sourceId: string;
  readonly service: string;
  readonly indexedType: string;
  readonly title: string;
  readonly preview?: string;
  readonly url?: string;
  readonly state?: string;
}): GivenItem {
  return {
    service: item.service,
    type: item.indexedType,
    externalId: item.sourceId.slice(item.service.length + 1),
    urls: item.url === undefined ? [] : [item.url],
    ...(item.state === undefined ? {} : { state: item.state }),
    ...warning(item.title, `${item.title}\n${item.preview ?? ""}`),
  };
}

/** Every text in a tool's result, however deep: the model is given all of it. */
function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value !== "object" || value === null) return "";
  return Object.values(value).map(textOf).join("\n");
}

/** From an index tool's result: its two link fields, its state and whether it speaks to an assistant. */
export function givenIndexItem(
  item: Pick<
    RankedIndexItem,
    "id" | "service" | "name" | "url" | "canonicalUrl" | "rawMeta" | "semanticSnippet"
  >,
  type: string,
): GivenItem {
  return {
    service: item.service,
    type,
    externalId: item.id,
    urls: [item.url ?? "", item.canonicalUrl ?? ""],
    ...itemState(type, item.rawMeta),
    ...warning(item.name, textOf([item.name, item.semanticSnippet, item.rawMeta])),
  };
}
