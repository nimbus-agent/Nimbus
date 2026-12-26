/** The `nimbus demo` items in a fresh in-memory index, embedded by the given model. */

import { Database } from "bun:sqlite";

import { buildAcmeCorpus } from "../../../src/demo/corpus/acme.ts";
import type { DemoItem } from "../../../src/demo/corpus/types.ts";
import { SqliteEmbeddingPipeline } from "../../../src/embedding/pipeline.ts";
import type { Embedder } from "../../../src/embedding/types.ts";
import { upsertIndexedItem } from "../../../src/index/item-store.ts";
import { LocalIndex } from "../../../src/index/local-index.ts";
import { hybridSearch } from "../../../src/search/hybrid.ts";
import { TOP } from "./score.ts";

/** A fixed clock, so recency never moves a score between runs. */
const NOW_MS = Date.UTC(2026, 0, 15, 12);

/**
 * - `keyword`: `searchRankedAsync` with semantic search off;
 * - `vector`: the embedding half alone, which no command runs;
 * - `both`: `searchRankedAsync` as `nimbus search` and `nimbus ask` call it.
 */
export type Mode = "keyword" | "vector" | "both";

export interface DemoIndex {
  search(mode: Mode, query: string): Promise<string[]>;
  readonly items: number;
  close(): void;
}

export function demoItems(): DemoItem[] {
  const c = buildAcmeCorpus();
  return [
    ...c.issues,
    ...c.pullRequests,
    ...c.reviews,
    ...c.ciRuns,
    ...c.incidents,
    ...c.oncallShifts,
    ...c.messages,
  ];
}

export async function openDemoIndex(embedder: Embedder): Promise<DemoIndex> {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const items = demoItems();
  for (const i of items) {
    upsertIndexedItem(db, {
      service: i.service,
      type: i.type,
      externalId: i.externalId,
      title: i.title,
      body: i.body,
      modifiedAt: NOW_MS + i.offsetMs,
      syncedAt: NOW_MS,
      metadata: i.metadata?.((offsetMs) => NOW_MS + offsetMs) ?? {},
    });
  }
  await new SqliteEmbeddingPipeline({ db, embedder }).backfillAll();
  const embedQuery = async (text: string): Promise<Float32Array> => {
    const [vector] = await embedder.embed([text]);
    if (vector === undefined) throw new Error("the model returned no vector");
    return vector;
  };
  const index = new LocalIndex(db, {
    semanticSearch: {
      model: embedder.model,
      embedQuery,
      embedQueryDualOutcome: async (text) => ({
        vectors: {
          vec384: await embedQuery(text),
          vec1536: null,
          model384: embedder.model,
          model1536: null,
        },
        degraded: null,
      }),
      activeBackfillPass: () => null,
    },
  });
  return {
    items: items.length,
    close: () => db.close(),
    async search(mode, query) {
      if (mode === "vector") {
        const hits = hybridSearch(db, {
          query,
          limit: TOP,
          embeddingModel: embedder.model,
          queryEmbedding: await embedQuery(query),
          bm25Weight: 0,
          vectorWeight: 1,
        });
        return hits.map((h) => h.item.title);
      }
      const { items: found } = await index.searchRankedAsync(
        { name: query, limit: TOP },
        { semantic: mode === "both", nowMs: NOW_MS },
      );
      return found.map((f) => f.name);
    },
  };
}
