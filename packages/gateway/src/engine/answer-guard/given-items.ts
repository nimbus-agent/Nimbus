import type { RankedIndexItem } from "../../index/ranked-item.ts";
import { itemState } from "../item-state.ts";

/** What the answer's checks know of an item that the model was given. Never its text. */
export interface GivenItem {
  readonly service: string;
  readonly type: string;
  /** The item's id at its source: `SHOP-12`, `acme/shop#101`. */
  readonly externalId: string;
  readonly urls: readonly string[];
  /** As the source calls it (`In Review`); `unknown` for an issue whose state was never stored. */
  readonly state?: string;
}

/** From an item of the indexed context; `sourceId` is its primary key, `<service>:<id at the source>`. */
export function givenContextItem(item: {
  readonly sourceId: string;
  readonly service: string;
  readonly indexedType: string;
  readonly url?: string;
  readonly state?: string;
}): GivenItem {
  return {
    service: item.service,
    type: item.indexedType,
    externalId: item.sourceId.slice(item.service.length + 1),
    urls: item.url === undefined ? [] : [item.url],
    ...(item.state === undefined ? {} : { state: item.state }),
  };
}

/** From an index tool's result: its two link fields and its state, never the rest of `rawMeta`. */
export function givenIndexItem(
  item: Pick<RankedIndexItem, "id" | "service" | "url" | "canonicalUrl" | "rawMeta">,
  type: string,
): GivenItem {
  return {
    service: item.service,
    type,
    externalId: item.id,
    urls: [item.url ?? "", item.canonicalUrl ?? ""],
    ...itemState(type, item.rawMeta),
  };
}
