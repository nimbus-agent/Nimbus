import type { Database } from "bun:sqlite";
import type { ServiceFilter } from "../index/service-filter.ts";
import {
  dedupeHybridByCanonicalUrl,
  keywordHits,
  runVectorSearch,
  scoreHybridItems,
} from "./hybrid-internal.ts";
import type { HybridSearchOptions, HybridSearchResult } from "./hybrid-types.ts";

export type HybridSearchOutcome = {
  readonly results: HybridSearchResult[];
  /**
   * The query has a word in it, and the keyword arm found no item in scope that holds any of its
   * words. Whatever `results` holds then came from the vector arm alone: the nearest by meaning,
   * which exist for every query, related or not.
   */
  readonly noKeywordMatch: boolean;
  /**
   * How many items in scope the keyword arm found: those that hold every word of the query, then,
   * when they do not fill the page, those that hold any of them. Each of the two reads stops at
   * the page limit, so a value at or above the limit is a floor.
   */
  readonly keywordMatches: number;
};

/** A letter or a digit: what the keyword arm can match. `?!` alone has no word to find. */
const HAS_WORD = /[\p{L}\p{N}]/u;

export function hybridSearch(db: Database, opts: HybridSearchOptions): HybridSearchResult[] {
  return hybridSearchWithFacts(db, opts).results;
}

/**
 * Synchronous: both retrieval passes and the fusion are `bun:sqlite` reads, which block, so there
 * is nothing to await. The caller embeds the query vector first and passes it in.
 */
export function hybridSearchWithFacts(
  db: Database,
  opts: HybridSearchOptions,
): HybridSearchOutcome {
  const nameQ = opts.query.trim();
  const k = opts.rrfK ?? 60;
  const wB = opts.bm25Weight ?? 0.6;
  const wV = opts.vectorWeight ?? 0.4;
  const limit = Math.min(500, Math.max(1, Math.floor(opts.limit)));
  const contextN = Math.min(8, Math.max(0, Math.floor(opts.contextChunks ?? 2)));

  let serviceFilter: ServiceFilter | undefined;
  if (opts.service !== undefined && opts.service !== "") {
    serviceFilter = opts.service;
  }

  const bm25Hits = keywordHits(db, nameQ, limit, serviceFilter, opts);
  const vecHitsRaw = runVectorSearch(db, opts, limit, serviceFilter, nameQ);
  const scored = scoreHybridItems(bm25Hits, vecHitsRaw, {
    db,
    opts,
    k,
    wB,
    wV,
    contextN,
  });
  const deduped = dedupeHybridByCanonicalUrl(scored);
  return {
    results: deduped.slice(0, limit),
    noKeywordMatch: bm25Hits.length === 0 && HAS_WORD.test(nameQ),
    keywordMatches: bm25Hits.length,
  };
}
