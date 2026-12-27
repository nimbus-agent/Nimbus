import type { AtClause } from "../index/item-history-at.ts";
import type { ServiceFilter } from "../index/service-filter.ts";

export type HybridIndexedItem = {
  id: string;
  service: string;
  type: string;
  external_id: string;
  title: string;
  body_preview: string | null;
  url: string | null;
  canonical_url: string | null;
  modified_at: number;
  author_id: string | null;
  metadata: string | null;
  synced_at: number;
  pinned: number;
};

export type HybridSearchOptions = {
  query: string;
  limit: number;
  service?: ServiceFilter;
  itemType?: string;
  /**
   * Inclusive lower bound on `item.modified_at`. Any defined value bounds, 0 and negatives included:
   * a pre-1970 filesystem mtime is stored negative, and the keyword-only path binds 0 as well.
   */
  since?: number;
  /** Inclusive upper bound on `item.modified_at`, the counterpart of `since`. */
  until?: number;
  semantic?: boolean;
  bm25Weight?: number;
  vectorWeight?: number;
  rrfK?: number;
  embeddingModel: string;
  queryEmbedding?: Float32Array;
  queryEmbedding1536?: Float32Array;
  embeddingModel1536?: string;
  contextChunks?: number;
  /** Point-in-time admit clause over alias `i` (`--at`): applied to BOTH arms before ranking. */
  at?: AtClause;
};

export type HybridSearchResult = {
  item: HybridIndexedItem;
  bm25Rank: number | null;
  vectorRank: number | null;
  rrfScore: number;
  duplicates?: readonly string[];
  semanticSnippet?: string;
};
