/** Ranked search over the `item` table: keyword, hybrid, point-in-time and paging. */
import type { Database } from "bun:sqlite";
import type { NimbusItem } from "@nimbus-dev/sdk";
import type { QueryLatencyKind } from "../../db/latency-ring-buffer.ts";
import {
  compositeSearchScore,
  normalizeHigherIsBetter,
  recencyScore,
  servicePriorityScore,
} from "../../engine/search-ranking.ts";
import { hybridSearchWithFacts } from "../../search/hybrid.ts";
// Aliased to this file's names: `ItemRow` is the same `item` row shape hybrid search selects, and
// `ftsTitleMatchQuery` is the name engine/ comments use when they describe its tokenising.
import { ftsMatchQuery as ftsTitleMatchQuery } from "../../search/hybrid-internal.ts";
import type { HybridIndexedItem as ItemRow } from "../../search/hybrid-types.ts";
import { buildHybridSearchOptions } from "../hybrid-search-options.ts";
import {
  annotateStateAt,
  buildAtClause,
  buildAtGapClause,
  earliestHistoryMs,
  type PointInTimeFacts,
} from "../item-history-at.ts";
import { readIndexedUserVersion } from "../migrations/schema-refusal.ts";
import type { RankedIndexItem } from "../ranked-item.ts";
import { type IndexSearchQuery, searchFiltersAndParams } from "../search-filters.ts";
import {
  retrievalFromOutcome,
  type SearchRankedResult,
  unrankedReasonFor,
  unrankedRetrieval,
  withKeywordFacts,
} from "../search-retrieval.ts";
import { serviceCondition } from "../service-filter.ts";
import { ensureSqliteVecForConnection } from "../sqlite-vec-load.ts";
import {
  dedupeRankedByCanonicalUrl,
  rowToItem,
  rowToRankedItem,
  type ScoreComponents,
} from "./rows.ts";
import type { SearchRankOptions, SemanticSearchDeps } from "./types.ts";

export type EmitQueryLatency = (
  kind: QueryLatencyKind,
  latencyMs: number,
  slowHint: string | null,
) => void;

/** What the async search needs from the index that runs it: its keyword search stays its own method. */
export interface AsyncSearchContext {
  readonly db: Database;
  readonly semanticSearch: SemanticSearchDeps | undefined;
  readonly emitQueryLatency: EmitQueryLatency;
  searchRanked(query: IndexSearchQuery, options?: SearchRankOptions): RankedIndexItem[];
  pointInTimeFacts(query: IndexSearchQuery): PointInTimeFacts | undefined;
}

function pointInTimeField(facts: PointInTimeFacts | undefined): { pointInTime?: PointInTimeFacts } {
  return facts === undefined ? {} : { pointInTime: facts };
}

function searchWithFtsOrderRank(
  db: Database,
  fts: string,
  whereExtra: string,
  params: Array<string | number>,
  limit: number,
): ItemRow[] {
  const sql = `
      SELECT i.id, i.service, i.type, i.external_id, i.title, i.body_preview, i.url, i.canonical_url,
             i.modified_at, i.author_id, i.metadata, i.synced_at, i.pinned
      FROM item i
      INNER JOIN item_fts ON i.rowid = item_fts.rowid
      WHERE item_fts MATCH ? ${whereExtra}
      ORDER BY rank
      LIMIT ?
    `;
  const allParams = [fts, ...params, limit];
  return db.query(sql).all(...allParams) as ItemRow[];
}

function searchWithoutFtsOrdered(
  db: Database,
  filters: string[],
  params: Array<string | number>,
  limit: number,
): ItemRow[] {
  const orderClause = " ORDER BY i.modified_at DESC";
  const sql =
    filters.length > 0
      ? `SELECT i.* FROM item i WHERE ${filters.join(" AND ")}${orderClause} LIMIT ?`
      : `SELECT i.* FROM item i${orderClause} LIMIT ?`;
  const allParams = [...params, limit];
  return db.query(sql).all(...allParams) as ItemRow[];
}

export function searchRankedItems(
  db: Database,
  emitQueryLatency: EmitQueryLatency,
  query: IndexSearchQuery,
  options?: SearchRankOptions,
): RankedIndexItem[] {
  const t0 = performance.now();
  const candidateLimit = Math.min(500, Math.max(1, Math.floor(options?.candidateLimit ?? 500)));
  const now = options?.nowMs ?? Date.now();
  const priorities = options?.searchServicePriority ?? new Map<string, number>();

  const nameQ = query.name?.trim() ?? "";
  const useFts = nameQ.length > 0;
  const fts = useFts ? ftsTitleMatchQuery(nameQ) : "";

  try {
    if (useFts && fts === "") {
      return [];
    }

    const at = query.atMs === undefined ? undefined : buildAtClause(db, query.atMs, "i");
    const { filters, params, whereExtra } = searchFiltersAndParams(query, at);

    let rows: ItemRow[];
    let normBm25: number[];

    if (useFts) {
      rows = searchWithFtsOrderRank(db, fts, whereExtra, params, candidateLimit);
      normBm25 =
        rows.length <= 1 ? rows.map(() => 1) : rows.map((_, i) => 1 - i / (rows.length - 1));
    } else {
      rows = searchWithoutFtsOrdered(db, filters, params, candidateLimit);
      normBm25 = rows.map(() => 0.5);
    }

    const scored: Array<{ row: ItemRow; score: number; components?: ScoreComponents }> = rows.map(
      (row, i) => {
        const mod = Number(row.modified_at);
        const rec = recencyScore(mod, now);
        const sp = servicePriorityScore(row.service, priorities);
        const bm = normBm25[i] ?? 0.5;
        const comp = compositeSearchScore(bm, rec, sp);
        return {
          row,
          score: comp,
          components: {
            matchScore: bm,
            recencyComponent: rec,
            servicePriorityComponent: sp,
            scoringFormula: "fts_rank" as const,
          },
        };
      },
    );

    scored.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return b.row.modified_at - a.row.modified_at;
    });

    const out = dedupeRankedByCanonicalUrl(scored);

    const limit = Math.min(500, Math.max(1, query.limit ?? 50));
    const page = out.slice(0, limit);
    return query.atMs === undefined ? page : annotateStateAt(db, page, query.atMs);
  } finally {
    const kind: QueryLatencyKind = useFts ? "fts" : "sql";
    const hint = useFts
      ? nameQ.slice(0, 200) || null
      : `browse:${query.service ?? "*"}:${query.itemType ?? "*"}`;
    emitQueryLatency(kind, performance.now() - t0, hint);
  }
}

/**
 * The facts a point-in-time (`atMs`) answer discloses: the instant, the earliest history row for the
 * in-scope service (or any), and how many KEYWORD matches (same `MATCH`, same service and type filter)
 * could not be placed at that time. Items that hold only some of the words, and vector-only
 * candidates, that the clause drops are not counted: a stated
 * bound. Undefined when the query has no `atMs`.
 */
export function searchPointInTimeFacts(
  db: Database,
  query: IndexSearchQuery,
): PointInTimeFacts | undefined {
  const atMs = query.atMs;
  if (atMs === undefined) return undefined;
  const services = serviceCondition(query.service)?.params;
  const historyStartMs = earliestHistoryMs(db, services);
  const gap = buildAtGapClause(db, atMs, "i");
  const { whereExtra, params } = searchFiltersAndParams(query, gap);
  const nameQ = query.name?.trim() ?? "";
  let row: { n: number };
  if (nameQ === "") {
    const where = whereExtra.replace(/^AND /, "WHERE ");
    row = db.query(`SELECT count(*) AS n FROM item i ${where}`).get(...params) as {
      n: number;
    };
  } else {
    const fts = ftsTitleMatchQuery(nameQ);
    if (fts === "") return { atMs, historyStartMs, gapCount: 0 };
    row = db
      .query(
        `SELECT count(*) AS n FROM item i INNER JOIN item_fts ON i.rowid = item_fts.rowid
         WHERE item_fts MATCH ? ${whereExtra}`,
      )
      .get(fts, ...params) as { n: number };
  }
  return { atMs, historyStartMs, gapCount: row.n };
}

/**
 * Ranked search plus the disclosure of what it actually did ({@link SearchRetrieval}). The
 * disclosure is built HERE, the one site that knows both whether the vector half came back and
 * whether a background embedding pass is running, and travels with the items so no caller can
 * report a keyword-only result as a complete semantic one.
 */
export async function searchRankedItemsAsync(
  index: AsyncSearchContext,
  query: IndexSearchQuery,
  options?: SearchRankOptions & { semantic?: boolean; contextChunks?: number },
): Promise<SearchRankedResult> {
  const { db } = index;
  const nameQ = query.name?.trim() ?? "";
  const semanticOn = options?.semantic ?? true;
  const ss = index.semanticSearch;
  const uv = readIndexedUserVersion(db);
  const vecReady = ensureSqliteVecForConnection(db, uv);
  const canHybrid = semanticOn && nameQ !== "" && ss !== undefined && uv >= 6 && vecReady;

  if (canHybrid) {
    const t0 = performance.now();
    try {
      const outcome = await ss.embedQueryDualOutcome(nameQ);
      const hybridOpts = buildHybridSearchOptions(
        db,
        query,
        { query: nameQ, embeddingModel: ss.model, contextChunks: options?.contextChunks ?? 2 },
        outcome.vectors,
      );
      // Snapshot the backfill pass when RANKING starts, not before the query embedding: that
      // await can span the whole embedding budget, during which a pass may start or finish.
      const ranking = retrievalFromOutcome(outcome, ss.activeBackfillPass());
      const {
        results: hybridResults,
        noKeywordMatch,
        keywordMatches,
      } = hybridSearchWithFacts(db, hybridOpts);
      const retrieval = withKeywordFacts(ranking, {
        noKeywordMatch,
        keywordMatches,
        shown: hybridResults.length,
      });

      const normRrf = normalizeHigherIsBetter(hybridResults.map((h) => h.rrfScore));
      const now = options?.nowMs ?? Date.now();
      const priorities = options?.searchServicePriority ?? new Map();

      const items = hybridResults.map((h, i) => {
        const row = h.item;
        const rec = recencyScore(row.modified_at, now);
        const sp = servicePriorityScore(row.service, priorities);
        const nr = normRrf[i] ?? 0.5;
        const comp = compositeSearchScore(nr, rec, sp);
        const base = rowToRankedItem(row, comp, h.duplicates, {
          matchScore: nr,
          recencyComponent: rec,
          servicePriorityComponent: sp,
          scoringFormula: "hybrid_rrf",
        });
        const ranked: RankedIndexItem = {
          ...base,
          bm25Rank: h.bm25Rank,
          vectorRank: h.vectorRank,
        };
        if (h.semanticSnippet !== undefined) {
          ranked.semanticSnippet = h.semanticSnippet;
        }
        return ranked;
      });
      return {
        items: query.atMs === undefined ? items : annotateStateAt(db, items, query.atMs),
        retrieval,
        ...pointInTimeField(index.pointInTimeFacts(query)),
      };
    } finally {
      index.emitQueryLatency("hybrid", performance.now() - t0, nameQ.slice(0, 200) || null);
    }
  }

  return {
    items: index.searchRanked(query, options),
    retrieval: unrankedRetrieval(
      unrankedReasonFor({ nameQ, semanticOn, hasRuntime: ss !== undefined }),
      ss?.activeBackfillPass() ?? null,
    ),
    ...pointInTimeField(index.pointInTimeFacts(query)),
  };
}

export function fetchMoreIndexedItems(
  db: Database,
  emitQueryLatency: EmitQueryLatency,
  page: {
    readonly service: string;
    readonly indexedType: string;
    readonly offset: number;
    readonly limit: number;
    readonly atMs?: number | undefined;
  },
): NimbusItem[] {
  const { service, indexedType, offset, limit, atMs } = page;
  const t0 = performance.now();
  const lim = Math.min(100, Math.max(1, Math.floor(limit)));
  const off = Math.max(0, Math.floor(offset));
  const at = atMs === undefined ? undefined : buildAtClause(db, atMs, "item");
  try {
    const rows = db
      .query(
        `SELECT id, service, type, external_id, title, body_preview, url, canonical_url,
                modified_at, author_id, metadata, synced_at, pinned
         FROM item WHERE service = ? AND type = ?${at === undefined ? "" : ` AND ${at.sql}`}
         ORDER BY modified_at DESC LIMIT ? OFFSET ?`,
      )
      .all(service, indexedType, ...(at?.params ?? []), lim, off) as ItemRow[];
    const items = rows.map(rowToItem);
    return atMs === undefined ? items : annotateStateAt(db, items, atMs);
  } finally {
    emitQueryLatency("sql", performance.now() - t0, `fetchMore:${service}/${indexedType}`);
  }
}
