import type { Database } from "bun:sqlite";
import { type ServiceFilter, serviceCondition } from "../index/service-filter.ts";

import { type DualSearchOptions, vectorSearchChunksDual } from "./dual-search.ts";
import type { HybridIndexedItem, HybridSearchOptions, HybridSearchResult } from "./hybrid-types.ts";
import type { VectorChunkHit } from "./vec-store.ts";

export function rrfTerm(rank: number, k: number): number {
  return 1 / (k + rank);
}

export function bestVectorRanksByItem(hits: readonly { itemId: string }[]): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i < hits.length; i++) {
    const id = hits[i]?.itemId;
    if (id === undefined) {
      continue;
    }
    const r = i + 1;
    const prev = m.get(id);
    if (prev === undefined || r < prev) {
      m.set(id, r);
    }
  }
  return m;
}

export function chunkContextLines(
  db: Database,
  itemId: string,
  model: string,
  centerIndex: number,
  contextChunks: number,
): string[] {
  const n = Math.min(8, Math.max(0, Math.floor(contextChunks)));
  if (n === 0) {
    return [];
  }
  const low = Math.max(0, centerIndex - n);
  const high = centerIndex + n;
  const rows = db
    .query(
      `SELECT chunk_text FROM embedding_chunk
       WHERE item_id = ? AND model = ? AND chunk_index >= ? AND chunk_index <= ?
       ORDER BY chunk_index ASC`,
    )
    .all(itemId, model, low, high) as Array<{ chunk_text: string }>;
  return rows.map((r) => r.chunk_text);
}

function ftsTerms(name: string): string[] {
  return name
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .map((t) => {
      const escaped = t.replaceAll('"', '""');
      return `(title : "${escaped}"* OR body : "${escaped}"*)`;
    });
}

/** Items that hold EVERY word of `name` (as a prefix, in the title or the body). `""` for no words. */
export function ftsMatchQuery(name: string): string {
  return ftsTerms(name).join(" AND ");
}

/**
 * What an item that holds only some of the words counts for, against 1 for one that holds them all.
 * Small on purpose: at full weight, partial matches in an index of a few thousand items push the
 * embedding's right answers down (measured with `bench:search-quality` plus real commits as noise).
 */
const PARTIAL_MATCH_SHARE = 1 / 6;

/** `partial` marks an item that holds only some of the words. */
type Bm25Hit = { item: HybridIndexedItem; rank: number; partial?: true };

export function loadBm25Hits(
  db: Database,
  fts: string,
  limit: number,
  serviceFilter: ServiceFilter | undefined,
  opts: HybridSearchOptions,
): Bm25Hit[] {
  const params: Array<string | number> = [];
  let whereExtra = "";
  const inServices = serviceCondition(serviceFilter);
  if (inServices !== undefined) {
    whereExtra += ` AND ${inServices.sql}`;
    params.push(...inServices.params);
  }
  if (opts.itemType !== undefined && opts.itemType !== "") {
    whereExtra += " AND i.type = ?";
    params.push(opts.itemType);
  }
  if (opts.since !== undefined) {
    whereExtra += " AND i.modified_at >= ?";
    params.push(opts.since);
  }
  if (opts.until !== undefined) {
    whereExtra += " AND i.modified_at <= ?";
    params.push(opts.until);
  }
  if (opts.at !== undefined) {
    whereExtra += ` AND ${opts.at.sql}`;
    params.push(...opts.at.params);
  }
  const cap = Math.min(500, limit * 15);
  const sql = `
      SELECT i.id AS id, i.service AS service, i.type AS type, i.external_id AS external_id,
             i.title AS title, i.body_preview AS body_preview, i.url AS url, i.canonical_url AS canonical_url,
             i.modified_at AS modified_at, i.author_id AS author_id, i.metadata AS metadata,
             i.synced_at AS synced_at, i.pinned AS pinned
      FROM item i
      INNER JOIN item_fts ON i.rowid = item_fts.rowid
      WHERE item_fts MATCH ? ${whereExtra}
      ORDER BY rank
      LIMIT ?
    `;
  const rows = db.query(sql).all(fts, ...params, cap) as HybridIndexedItem[];
  const bm25Hits: Bm25Hit[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row !== undefined) {
      bm25Hits.push({ item: row, rank: i + 1 });
    }
  }
  return bm25Hits;
}

/**
 * The keyword arm of hybrid search: the items that hold every word, then, when those do not fill
 * the page, the items that hold any of them. A whole sentence rarely has all its words in one item,
 * so without the second read this arm finds nothing for it. In this arm a partial match always
 * ranks after every full one. The second read is the slow one (a common word matches much of the index).
 */
export function keywordHits(
  db: Database,
  nameQ: string,
  limit: number,
  serviceFilter: ServiceFilter | undefined,
  opts: HybridSearchOptions,
): Bm25Hit[] {
  const terms = ftsTerms(nameQ);
  if (terms.length === 0) return [];
  const full = loadBm25Hits(db, terms.join(" AND "), limit, serviceFilter, opts);
  if (terms.length === 1 || full.length >= limit || opts.semantic === false) return full;
  const seen = new Set(full.map((h) => h.item.id));
  const partial = loadBm25Hits(db, terms.join(" OR "), limit, serviceFilter, opts).filter(
    (h) => !seen.has(h.item.id),
  );
  return [
    ...full,
    ...partial.map((h, i) => ({
      item: h.item,
      rank: full.length + i + 1,
      partial: true as const,
    })),
  ];
}

/**
 * How many nearest chunks the vector arm asks for. Under `--at` or a modified_at window the KNN top-k is fixed BEFORE the temporal
 * clause applies (vec0 cannot filter inside `MATCH`), so a later item could occupy a slot and starve an
 * admitted one: ask for the maximum k (500). The residual recall bound is stated in the docs: a query whose
 * nearest 500 chunks are all newer than T gets no vector hits (the keyword arm is exact).
 */
export function vectorCandidateLimit(
  limit: number,
  query: { readonly pointInTime: boolean; readonly windowed: boolean },
): number {
  return query.pointInTime || query.windowed ? 500 : Math.min(500, limit * 25);
}

function hasWindow(opts: HybridSearchOptions): boolean {
  return opts.since !== undefined || opts.until !== undefined;
}

/** The scope filters of the vector arm: service, type, the modified_at window and the `--at` clause. */
function applyVectorFilters(
  dualOpts: DualSearchOptions,
  opts: HybridSearchOptions,
  serviceFilter: ServiceFilter | undefined,
): void {
  if (serviceFilter !== undefined) dualOpts.service = serviceFilter;
  if (opts.itemType !== undefined && opts.itemType !== "") dualOpts.itemType = opts.itemType;
  if (opts.since !== undefined) dualOpts.since = opts.since;
  if (opts.until !== undefined) dualOpts.until = opts.until;
  if (opts.at !== undefined) dualOpts.at = opts.at;
}

function dualVectorOptions(
  opts: HybridSearchOptions,
  limit: number,
  serviceFilter: ServiceFilter | undefined,
): DualSearchOptions {
  const dualOpts: DualSearchOptions = {
    limit: vectorCandidateLimit(limit, {
      pointInTime: opts.at !== undefined,
      windowed: hasWindow(opts),
    }),
  };
  if (opts.queryEmbedding !== undefined) {
    dualOpts.queryEmbedding384 = opts.queryEmbedding;
    dualOpts.model384 = opts.embeddingModel;
  }
  if (opts.queryEmbedding1536 !== undefined && opts.embeddingModel1536 !== undefined) {
    dualOpts.queryEmbedding1536 = opts.queryEmbedding1536;
    dualOpts.model1536 = opts.embeddingModel1536;
  }
  applyVectorFilters(dualOpts, opts, serviceFilter);
  return dualOpts;
}

export function runVectorSearch(
  db: Database,
  opts: HybridSearchOptions,
  limit: number,
  serviceFilter: ServiceFilter | undefined,
  nameQ: string,
): VectorChunkHit[] {
  const semantic = opts.semantic ?? true;
  if (!semantic || nameQ.length === 0) {
    return [];
  }
  const has384 = opts.queryEmbedding !== undefined;
  const has1536 = opts.queryEmbedding1536 !== undefined;
  if (!has384 && !has1536) {
    return [];
  }
  return vectorSearchChunksDual(db, dualVectorOptions(opts, limit, serviceFilter));
}

export function dedupeHybridByCanonicalUrl(results: HybridSearchResult[]): HybridSearchResult[] {
  const out: HybridSearchResult[] = [];
  const canonicalToIdx = new Map<string, number>();
  for (const r of results) {
    const canon = r.item.canonical_url;
    if (canon === null || canon === undefined || canon.trim() === "") {
      out.push(r);
      continue;
    }
    const c = canon.trim();
    const idx = canonicalToIdx.get(c);
    if (idx === undefined) {
      canonicalToIdx.set(c, out.length);
      out.push(r);
      continue;
    }
    const prev = out[idx];
    if (prev === undefined) {
      out.push(r);
      continue;
    }
    const dups = [...(prev.duplicates ?? []), r.item.service];
    out[idx] = { ...prev, duplicates: dups };
  }
  return out;
}

const HYBRID_ITEM_ROW_SQL = `SELECT i.id AS id, i.service AS service, i.type AS type, i.external_id AS external_id,
            i.title AS title, i.body_preview AS body_preview, i.url AS url, i.canonical_url AS canonical_url,
            i.modified_at AS modified_at, i.author_id AS author_id, i.metadata AS metadata,
            i.synced_at AS synced_at, i.pinned AS pinned
            FROM item i WHERE i.id = ?`;

export type HybridScoringParams = {
  db: Database;
  opts: HybridSearchOptions;
  k: number;
  wB: number;
  wV: number;
  contextN: number;
};

type HybridScoreWork = {
  params: HybridScoringParams;
  bm25ById: Map<string, Bm25Hit>;
  vecBestRank: Map<string, number>;
  winningChunkByItem: Map<string, VectorChunkHit>;
  itemIds: string[];
};

function firstChunkByItem(vecHitsRaw: VectorChunkHit[]): Map<string, VectorChunkHit> {
  const m = new Map<string, VectorChunkHit>();
  for (const h of vecHitsRaw) {
    if (m.has(h.itemId)) {
      continue;
    }
    m.set(h.itemId, h);
  }
  return m;
}

function hybridItemIdUnion(bm25Hits: Bm25Hit[], vecBestRank: Map<string, number>): string[] {
  const ids = new Set<string>();
  for (const h of bm25Hits) {
    ids.add(h.item.id);
  }
  for (const id of vecBestRank.keys()) {
    ids.add(id);
  }
  return [...ids];
}

function sortHybridResultsByRrf(scored: HybridSearchResult[]): void {
  scored.sort((a, b) => {
    if (b.rrfScore !== a.rrfScore) {
      return b.rrfScore - a.rrfScore;
    }
    return b.item.modified_at - a.item.modified_at;
  });
}

function semanticSnippetForHit(
  work: HybridScoreWork,
  itemId: string,
  win: VectorChunkHit | undefined,
): string | undefined {
  if (win === undefined) {
    return undefined;
  }
  const { db, opts, contextN } = work.params;
  const parts =
    contextN > 0
      ? chunkContextLines(db, itemId, opts.embeddingModel, win.chunkIndex, contextN)
      : [win.chunkText];
  return parts.join("\n---\n");
}

function tryBuildHybridHit(itemId: string, work: HybridScoreWork): HybridSearchResult | null {
  const { db, k, wB, wV } = work.params;
  const keyword = work.bm25ById.get(itemId);
  const rb = keyword?.rank;
  const rv = work.vecBestRank.get(itemId);
  const share = keyword?.partial === true ? PARTIAL_MATCH_SHARE : 1;
  const rrfB = rb === undefined ? 0 : wB * share * rrfTerm(rb, k);
  const rrfV = rv === undefined ? 0 : wV * rrfTerm(rv, k);
  const rrfScore = rrfB + rrfV;
  if (rrfScore <= 0) {
    return null;
  }
  const row =
    keyword?.item ?? (db.query(HYBRID_ITEM_ROW_SQL).get(itemId) as HybridIndexedItem | null);
  if (row === null || row === undefined) {
    return null;
  }
  const snippet = semanticSnippetForHit(work, itemId, work.winningChunkByItem.get(itemId));
  const hit: HybridSearchResult = {
    item: row,
    bm25Rank: rb ?? null,
    vectorRank: rv ?? null,
    rrfScore,
  };
  if (snippet !== undefined) {
    hit.semanticSnippet = snippet;
  }
  return hit;
}

export function scoreHybridItems(
  bm25Hits: Bm25Hit[],
  vecHitsRaw: VectorChunkHit[],
  scoring: HybridScoringParams,
): HybridSearchResult[] {
  const bm25ById = new Map(bm25Hits.map((h) => [h.item.id, h]));
  const vecBestRank = bestVectorRanksByItem(vecHitsRaw);
  const winningChunkByItem = firstChunkByItem(vecHitsRaw);
  const itemIds = hybridItemIdUnion(bm25Hits, vecBestRank);

  const work: HybridScoreWork = {
    params: scoring,
    bm25ById,
    vecBestRank,
    winningChunkByItem,
    itemIds,
  };

  const scored: HybridSearchResult[] = [];
  for (const id of itemIds) {
    const hit = tryBuildHybridHit(id, work);
    if (hit !== null) {
      scored.push(hit);
    }
  }
  sortHybridResultsByRrf(scored);
  return scored;
}
