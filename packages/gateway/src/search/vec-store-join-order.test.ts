import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  BASE_TS,
  fullSchemaDb,
  QUERY_VEC,
  seedCorpus,
  VEC_AVAILABLE,
} from "./testing/vec-store-join-order.test-helpers.ts";
import { vectorSearchChunks } from "./vec-store.ts";

type ChunkRow = {
  itemId: string;
  chunkIndex: number;
  chunkText: string;
  vecRowid: number;
  distance: number;
};

type SearchOpts = {
  queryEmbedding: Float32Array;
  model: string;
  limit: number;
  service?: string;
  itemType?: string;
  since?: number;
  metadataChannelIn?: readonly string[];
};

/**
 * `vectorSearchChunks`'s query EXACTLY as it stood BEFORE the fix — transcribed from
 * `git show c2d00d72:packages/gateway/src/search/vec-store.ts`, the parent of the commit that
 * introduced the `CROSS JOIN`.
 *
 * This is what makes the equivalence cases a genuine before/after comparison rather than a
 * restatement of the new behaviour: the expectation is recomputed by the OLD query, against the
 * same seeded database, on every run.
 *
 * **Do not regenerate this from the current implementation.** It is a frozen baseline. If the
 * production SELECT list or filter set legitimately changes, the change has to be made here
 * deliberately and the equivalence re-argued — which is the point.
 */
function preFixVectorSearchChunks(db: Database, options: SearchOpts): ChunkRow[] {
  const dims = options.queryEmbedding.length;
  const vecTable = `"vec_items_${String(dims)}"`;
  const lim = Math.min(500, Math.max(1, Math.floor(options.limit)));
  const q = new Float32Array(options.queryEmbedding);
  let sql = `
    SELECT ec.item_id AS itemId, ec.chunk_index AS chunkIndex, ec.chunk_text AS chunkText,
           ec.vec_rowid AS vecRowid, knn.distance AS distance
    FROM (
      SELECT rowid, distance FROM ${vecTable} WHERE embedding MATCH ? AND k = ?
    ) knn
    INNER JOIN embedding_chunk ec ON ec.vec_rowid = knn.rowid AND ec.model = ?
    INNER JOIN item i ON i.id = ec.item_id
    WHERE 1 = 1
  `;
  const params: Array<string | number | Float32Array> = [q, lim, options.model];
  if (options.service !== undefined && options.service !== "") {
    sql += ` AND i.service = ?`;
    params.push(options.service);
  }
  if (options.itemType !== undefined && options.itemType !== "") {
    sql += ` AND i.type = ?`;
    params.push(options.itemType);
  }
  if (options.since !== undefined && options.since > 0) {
    sql += ` AND i.modified_at >= ?`;
    params.push(options.since);
  }
  if (options.metadataChannelIn !== undefined && options.metadataChannelIn.length > 0) {
    const placeholders = options.metadataChannelIn.map(() => "?").join(", ");
    sql += ` AND json_extract(i.metadata, '$.channel') IN (${placeholders})`;
    for (const ch of options.metadataChannelIn) params.push(ch);
  }
  sql += ` ORDER BY knn.distance`;
  return db.query(sql).all(...params) as ChunkRow[];
}

/**
 * A deliberately TIE-BEARING corpus: 60 items in groups of 3 sharing a byte-identical embedding,
 * so each group's three rows have an exactly equal distance to any query.
 *
 * This is the case `seedCorpus` excludes by construction, and it is not exotic — duplicate chunk
 * text produces byte-identical embeddings and therefore identical distances, which happens on any
 * real index carrying boilerplate, templates or re-posted content. Before the tiebreak landed,
 * the pre-fix and post-fix queries returned the SAME SET here with every tie group REVERSED
 * (vec_rowids 1,2,3,4,5,6,… versus 3,2,1,6,5,4,…).
 */
function seedTieCorpus(db: Database): void {
  for (let i = 0; i < 60; i += 1) {
    const id = `tie:${String(i)}`;
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview,
          modified_at, synced_at, metadata)
       VALUES (?, 'github', 'issue', ?, ?, 'B', ?, ?, '{}')`,
      [id, String(i), `T${String(i)}`, BASE_TS + i, BASE_TS],
    );
    const v = new Float32Array(384);
    v[0] = 1;
    // Integer division by 3: rows 0,1,2 share one vector, 3,4,5 the next, and so on.
    v[1] = Math.floor(i / 3) / 128;
    db.run(`INSERT INTO vec_items_384 (rowid, embedding) VALUES (?, vec_f32(?))`, [i + 1, v]);
    db.run(
      `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
       VALUES (?, 0, ?, ?, 'local:minilm', 384, ?)`,
      [id, `chunk ${String(i)}`, i + 1, BASE_TS],
    );
  }
}

const FILTER_CASES: ReadonlyArray<{ name: string; opts: SearchOpts }> = [
  { name: "no filters", opts: { queryEmbedding: QUERY_VEC, model: "local:minilm", limit: 25 } },
  {
    name: "service filter",
    opts: { queryEmbedding: QUERY_VEC, model: "local:minilm", limit: 25, service: "github" },
  },
  {
    name: "itemType filter",
    opts: { queryEmbedding: QUERY_VEC, model: "local:minilm", limit: 25, itemType: "issue" },
  },
  {
    name: "since filter",
    opts: { queryEmbedding: QUERY_VEC, model: "local:minilm", limit: 40, since: BASE_TS + 20_000 },
  },
  {
    name: "metadataChannelIn filter",
    opts: {
      queryEmbedding: QUERY_VEC,
      model: "local:minilm",
      limit: 40,
      metadataChannelIn: ["alpha", "gamma"],
    },
  },
  {
    name: "every filter at once",
    opts: {
      queryEmbedding: QUERY_VEC,
      model: "local:minilm",
      limit: 40,
      service: "github",
      itemType: "issue",
      since: BASE_TS + 4_000,
      metadataChannelIn: ["alpha"],
    },
  },
  {
    name: "an unknown model selects nothing",
    opts: { queryEmbedding: QUERY_VEC, model: "nonexistent:model", limit: 25 },
  },
  {
    name: "limit smaller than the corpus",
    opts: { queryEmbedding: QUERY_VEC, model: "local:minilm", limit: 3 },
  },
];

describe.skipIf(!VEC_AVAILABLE)(
  "vectorSearchChunks — results unchanged by the join-order fix",
  () => {
    for (const c of FILTER_CASES) {
      test(`matches the pre-fix query exactly: ${c.name}`, () => {
        const db = fullSchemaDb();
        try {
          seedCorpus(db);
          const before = preFixVectorSearchChunks(db, c.opts);
          const after = vectorSearchChunks(db, c.opts);
          // Deep equality over ids, chunk indexes, text, rowids, distances AND their order.
          expect(after).toEqual(before);
        } finally {
          db.close();
        }
      });
    }

    test("EXACT TIES: same rows in the same order, not merely the same set", () => {
      const db = fullSchemaDb();
      try {
        seedTieCorpus(db);
        const opts = { queryEmbedding: QUERY_VEC, model: "local:minilm", limit: 40 };
        const before = preFixVectorSearchChunks(db, opts);
        const after = vectorSearchChunks(db, opts);

        // POSITIVE CONTROL: this fixture must actually contain ties, or the case is the same as
        // every other one above and proves nothing new. Groups of three share one embedding.
        const byDistance = new Map<number, number>();
        for (const r of before) byDistance.set(r.distance, (byDistance.get(r.distance) ?? 0) + 1);
        const tieGroups = [...byDistance.values()].filter((n) => n > 1);
        expect(tieGroups.length).toBeGreaterThan(3);
        expect(Math.max(...tieGroups)).toBe(3);

        // Same SET — true even before the tiebreak landed, so on its own it proves nothing.
        const key = (r: ChunkRow): string => `${r.itemId}#${String(r.chunkIndex)}`;
        expect([...after.map(key)].sort()).toEqual([...before.map(key)].sort());

        // Same ORDER — this is the assertion that was FALSE before the tiebreak. Measured then:
        // before 1,2,3,4,5,6,… / after 3,2,1,6,5,4,… — every tie group reversed.
        expect(after).toEqual(before);
        expect(after.map((r) => r.vecRowid)).toEqual(before.map((r) => r.vecRowid));
      } finally {
        db.close();
      }
    });

    test("EXACT TIES: the tiebreak reproduces the PRE-FIX order rather than inventing one", () => {
      const db = fullSchemaDb();
      try {
        seedTieCorpus(db);
        const before = preFixVectorSearchChunks(db, {
          queryEmbedding: QUERY_VEC,
          model: "local:minilm",
          limit: 40,
        });
        // The claim the production comment makes, asserted rather than asserted-about: within each
        // group of equal distances the pre-fix query emitted ascending `vec_rowid`, because its
        // plan walked `idx_embedding_chunk_model` (ascending `embedding_chunk` rowid) and the
        // pipeline writes each vec row and its chunk row together with ascending ids. If this ever
        // stops holding, `ORDER BY ..., ec.vec_rowid ASC` is no longer "the pre-fix order" and the
        // claim in vec-store.ts, the spec and the CHANGELOG all have to be narrowed.
        let group: number[] = [];
        let groupDistance = Number.NaN;
        const checkGroup = (): void => {
          if (group.length > 1) expect(group).toEqual([...group].sort((a, b) => a - b));
        };
        for (const r of before) {
          if (r.distance !== groupDistance) {
            checkGroup();
            group = [];
            groupDistance = r.distance;
          }
          group.push(r.vecRowid);
        }
        checkGroup();
        // POSITIVE CONTROL: a fixture with too few ties would let the ascending-group loop above
        // pass vacuously.
        expect(before.length).toBeGreaterThan(20);
      } finally {
        db.close();
      }
    });

    test("the baseline is not vacuous — it returns rows, and the filters really narrow them", () => {
      const db = fullSchemaDb();
      try {
        seedCorpus(db);
        const unfiltered = preFixVectorSearchChunks(db, {
          queryEmbedding: QUERY_VEC,
          model: "local:minilm",
          limit: 25,
        });
        const filtered = preFixVectorSearchChunks(db, {
          queryEmbedding: QUERY_VEC,
          model: "local:minilm",
          limit: 25,
          service: "github",
        });
        // Without this, every `toEqual` above could be comparing two empty arrays and passing.
        expect(unfiltered.length).toBeGreaterThan(5);
        expect(filtered.length).toBeGreaterThan(0);
        expect(filtered.length).toBeLessThan(unfiltered.length);
        // Distances are strictly increasing, so the ordering assertion above has real content.
        const distances = unfiltered.map((r) => r.distance);
        expect(new Set(distances).size).toBe(distances.length);
        // The other-model chunk never appears.
        expect(unfiltered.every((r) => r.chunkText !== "other-model chunk")).toBe(true);
      } finally {
        db.close();
      }
    });
  },
);
