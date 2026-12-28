import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { upsertIndexedItem } from "../index/item-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { SqliteEmbeddingPipeline } from "./pipeline.ts";
import {
  freshDb,
  mockEmbedder,
  stubEmbedder,
  VEC_AVAILABLE,
} from "./testing/pipeline.test-helpers.ts";
import type { Embedder } from "./types.ts";

describe.skipIf(!VEC_AVAILABLE)("SqliteEmbeddingPipeline", () => {
  test("embedItem writes chunks and vectors; item delete cascades", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const now = Date.now();
    upsertIndexedItem(db, {
      service: "filesystem",
      type: "file",
      externalId: "f1",
      title: "alpha",
      bodyPreview: "beta gamma",
      modifiedAt: now,
      syncedAt: now,
    });
    const itemId = "filesystem:f1";

    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder: mockEmbedder(384, "test-model"),
    });
    await pipeline.embedItem({
      id: itemId,
      service: "filesystem",
      type: "file",
      title: "alpha",
      body_preview: "beta gamma",
    });

    const chunkCount = db.query("SELECT COUNT(*) AS c FROM embedding_chunk").get() as { c: number };
    expect(chunkCount.c).toBeGreaterThanOrEqual(1);
    const vecCount = db.query("SELECT COUNT(*) AS c FROM vec_items_384").get() as { c: number };
    expect(vecCount.c).toBe(chunkCount.c);

    db.run("DELETE FROM item WHERE id = ?", [itemId]);
    expect((db.query("SELECT COUNT(*) AS c FROM embedding_chunk").get() as { c: number }).c).toBe(
      0,
    );
    expect((db.query("SELECT COUNT(*) AS c FROM vec_items_384").get() as { c: number }).c).toBe(0);
  });

  test("deleteItemEmbeddings removes rows without deleting item", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const now = Date.now();
    upsertIndexedItem(db, {
      service: "s",
      type: "file",
      externalId: "x",
      title: "t",
      modifiedAt: now,
      syncedAt: now,
    });
    const itemId = "s:x";
    const pipeline = new SqliteEmbeddingPipeline({ db, embedder: mockEmbedder(384, "m2") });
    await pipeline.embedItem({
      id: itemId,
      service: "s",
      type: "file",
      title: "t",
      body_preview: null,
    });
    pipeline.deleteItemEmbeddings(itemId);
    expect((db.query("SELECT COUNT(*) AS c FROM embedding_chunk").get() as { c: number }).c).toBe(
      0,
    );
    const row = db.query("SELECT id FROM item WHERE id = ?").get(itemId);
    expect(row).not.toBeNull();
  });

  test("backfillAll embeds items missing the current model", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const now = Date.now();
    for (const ext of ["a", "b"]) {
      upsertIndexedItem(db, {
        service: "s",
        type: "file",
        externalId: ext,
        title: `title ${ext}`,
        modifiedAt: now,
        syncedAt: now,
      });
    }
    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder: mockEmbedder(384, "bf"),
      backfillBatchSize: 1,
    });
    let last: [number, number] = [0, 0];
    await pipeline.backfillAll((done, total) => {
      last = [done, total];
    });
    expect(last[1]).toBe(2);
    expect(last[0]).toBe(2);
    const c = db
      .query("SELECT COUNT(DISTINCT item_id) AS c FROM embedding_chunk WHERE model = 'bf'")
      .get() as {
      c: number;
    };
    expect(c.c).toBe(2);
  });
});

describe.skipIf(!VEC_AVAILABLE)("SqliteEmbeddingPipeline — [embedding] pause_on_battery", () => {
  /** Seeds `count` items and returns an embedder that records how many texts it was asked for. */
  function seedAndCount(db: Database, count: number): { embedder: Embedder; calls: () => number } {
    const now = Date.now();
    for (let i = 0; i < count; i++) {
      upsertIndexedItem(db, {
        service: "s",
        type: "file",
        externalId: `pause-${i}`,
        title: `title ${i}`,
        modifiedAt: now,
        syncedAt: now,
      });
    }
    let calls = 0;
    return {
      embedder: {
        model: "pause-m",
        dims: 384,
        isLocal: true,
        async embed(texts: string[]) {
          calls += 1;
          return texts.map(() => new Float32Array(384).fill(0.01));
        },
      },
      calls: () => calls,
    };
  }

  test("a paused gate stops the loop before it embeds ANYTHING; releasing it lets the work run", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const { embedder, calls } = seedAndCount(db, 3);

    // Held closed, then opened — the real battery gate has exactly this shape (it does not resolve
    // while the host reports `battery`).
    let release!: (proceed: boolean) => void;
    let held: Promise<boolean> = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder,
      backfillBatchSize: 1,
      backfillGate: () => held,
    });

    const run = pipeline.backfillAll();
    // Positive control on the premise: the rows exist and WOULD be embedded, so a zero here is the
    // gate working rather than an empty table. Without this the assertion passes vacuously.
    expect((db.query("SELECT COUNT(*) AS c FROM item").get() as { c: number }).c).toBe(3);
    // A MACROTASK turn, not a microtask: an ungated backfill of three tiny items completes well
    // inside this, so a zero here means the gate held rather than that the work had not started.
    await new Promise<void>((r) => {
      setTimeout(r, 25);
    });
    expect(calls()).toBe(0);

    held = Promise.resolve(true);
    release(true);
    await run;
    expect(calls()).toBeGreaterThan(0);
    const embedded = db
      .query("SELECT COUNT(DISTINCT item_id) AS c FROM embedding_chunk WHERE model = 'pause-m'")
      .get() as { c: number };
    expect(embedded.c).toBe(3);
    db.close();
  });

  test("a gate that resolves false ends the backfill without embedding a single item", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const { embedder, calls } = seedAndCount(db, 3);
    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder,
      backfillBatchSize: 1,
      backfillGate: async () => false,
    });

    await pipeline.backfillAll();
    expect(calls()).toBe(0);
    db.close();
  });

  test("no gate at all is the old behaviour: the backfill runs unconditionally", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const { embedder, calls } = seedAndCount(db, 2);
    const pipeline = new SqliteEmbeddingPipeline({ db, embedder, backfillBatchSize: 1 });
    await pipeline.backfillAll();
    expect(calls()).toBeGreaterThan(0);
    db.close();
  });
});

describe.skipIf(!VEC_AVAILABLE)("SqliteEmbeddingPipeline — dim awareness", () => {
  test("rejects unsupported dims at construction", () => {
    const db = freshDb();
    expect(
      () =>
        new SqliteEmbeddingPipeline({
          db,
          embedder: stubEmbedder("bogus", 512, true),
        }),
    ).toThrow(/unsupported embedding dim/);
  });

  test("writes 1536-dim vectors to vec_items_1536", async () => {
    const db = freshDb();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview,
          modified_at, synced_at)
       VALUES (?, 'slack', 'message', 'e1', 'hello world', 'body', ?, ?)`,
      ["slack:e1", Date.now(), Date.now()],
    );
    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder: stubEmbedder("openai:text-embedding-3-small", 1536, false),
    });
    await pipeline.embedItem({
      id: "slack:e1",
      service: "slack",
      type: "message",
      title: "hello world",
      body_preview: "body",
    });
    const chunks = db
      .query(`SELECT model, dims FROM embedding_chunk WHERE item_id = ?`)
      .all("slack:e1") as Array<{ model: string; dims: number }>;
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks[0]?.dims).toBe(1536);
    const vecCount = (db.query(`SELECT count(*) AS c FROM vec_items_1536`).get() as { c: number })
      .c;
    expect(vecCount).toBe(chunks.length);
  });

  // --- Branch coverage additions ---

  test("embedItem returns early when text is entirely empty (pieces.length === 0)", async () => {
    const db = freshDb();
    // title and body_preview both empty → itemTextForEmbedding returns "" → chunkText returns []
    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder: stubEmbedder("Xenova/all-MiniLM-L6-v2", 384, true),
    });
    // No item in DB needed — the early return fires before any DB write
    await pipeline.embedItem({
      id: "x:1",
      service: "x",
      type: "t",
      title: "   ",
      body_preview: null,
    });
    const c = (db.query("SELECT COUNT(*) AS c FROM embedding_chunk").get() as { c: number }).c;
    expect(c).toBe(0);
  });

  test("embedItem throws when embedder returns wrong vector count", async () => {
    const db = freshDb();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
       VALUES (?, 'github', 'issue', 'e1', 'hello world', 'body text', ?, ?)`,
      ["github:e1", Date.now(), Date.now()],
    );
    // Use tiny maxChunkTokens to guarantee multiple chunks are produced so
    // that returning exactly 1 vector triggers the mismatch guard.
    const badEmbedder: Embedder = {
      model: "Xenova/all-MiniLM-L6-v2",
      dims: 384,
      isLocal: true,
      async embed(_texts) {
        // Always return exactly 1 vector regardless of how many chunks were produced
        return [new Float32Array(384)];
      },
    };
    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder: badEmbedder,
      chunkOptions: { maxChunkTokens: 1, overlapTokens: 0 },
    });
    await expect(
      pipeline.embedItem({
        id: "github:e1",
        service: "github",
        type: "issue",
        title: "hello world",
        body_preview: "body text",
      }),
    ).rejects.toThrow(/embedder returned/);
  });

  test("embedItem throws when a returned vector has wrong dimensionality", async () => {
    const db = freshDb();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
       VALUES (?, 'github', 'issue', 'e2', 'one sentence.', 'body text here.', ?, ?)`,
      ["github:e2", Date.now(), Date.now()],
    );
    const wrongDimEmbedder: Embedder = {
      model: "Xenova/all-MiniLM-L6-v2",
      dims: 384,
      isLocal: true,
      async embed(texts) {
        // Return the right count but wrong dims
        return texts.map(() => new Float32Array(128));
      },
    };
    const pipeline = new SqliteEmbeddingPipeline({ db, embedder: wrongDimEmbedder });
    await expect(
      pipeline.embedItem({
        id: "github:e2",
        service: "github",
        type: "issue",
        title: "one sentence.",
        body_preview: "body text here.",
      }),
    ).rejects.toThrow(/expected.*dim embedding/);
  });

  test("constructor clamps backfillBatchSize to 1 when given 0", async () => {
    const db = freshDb();
    // Math.max(1, 0) = 1 — exercises the clamping branch
    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder: stubEmbedder("Xenova/all-MiniLM-L6-v2", 384, true),
      backfillBatchSize: 0,
    });
    expect(pipeline.embeddingDims).toBe(384);
  });

  test("embedTexts delegates to embedder.embed", async () => {
    const db = freshDb();
    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder: stubEmbedder("Xenova/all-MiniLM-L6-v2", 384, true),
    });
    const result = await pipeline.embedTexts(["hello", "world"]);
    expect(result).toHaveLength(2);
    expect(result[0]).toBeInstanceOf(Float32Array);
    expect(result[0]).toHaveLength(384);
  });

  test("constructor clamps backfillConcurrency to 1 when given 0", async () => {
    const db = freshDb();
    // Math.max(1, 0) = 1 — exercises the concurrency clamping branch
    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder: stubEmbedder("Xenova/all-MiniLM-L6-v2", 384, true),
      backfillConcurrency: 0,
    });
    expect(pipeline.embeddingDims).toBe(384);
  });

  test("embedItem clears stale chunks+vectors when a depth downgrade leaves no embeddable text", async () => {
    const db = freshDb();
    const now = Date.now();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
       VALUES (?, 'gmail', 'email', 'e1', 'Q3 roadmap', 'a long email body with real content', ?, ?)`,
      ["gmail:e1", now, now],
    );
    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder: stubEmbedder("Xenova/all-MiniLM-L6-v2", 384, true),
    });

    // Full-depth embed: chunks + vectors exist, derived from the body.
    await pipeline.embedItem({
      id: "gmail:e1",
      service: "gmail",
      type: "email",
      title: "Q3 roadmap",
      body_preview: "a long email body with real content",
    });
    const before = (
      db.query("SELECT COUNT(*) AS c FROM embedding_chunk WHERE item_id = ?").get("gmail:e1") as {
        c: number;
      }
    ).c;
    expect(before).toBeGreaterThanOrEqual(1);
    const vecBefore = (db.query("SELECT COUNT(*) AS c FROM vec_items_384").get() as { c: number })
      .c;
    expect(vecBefore).toBe(before);

    // Depth downgrade to metadata_only: body and body_preview suppressed, and
    // here the title is also blank/whitespace — itemTextForEmbedding falls
    // through to "" and chunkText([]) hits the early return.
    await pipeline.embedItem({
      id: "gmail:e1",
      service: "gmail",
      type: "email",
      title: "   ",
      body_preview: null,
    });

    const afterChunks = (
      db.query("SELECT COUNT(*) AS c FROM embedding_chunk WHERE item_id = ?").get("gmail:e1") as {
        c: number;
      }
    ).c;
    expect(afterChunks).toBe(0);
    const vecAfter = (db.query("SELECT COUNT(*) AS c FROM vec_items_384").get() as { c: number }).c;
    expect(vecAfter).toBe(0);
  });

  test("embedItem still re-embeds title-only on downgrade when the title is non-empty (no regression)", async () => {
    const db = freshDb();
    const now = Date.now();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
       VALUES (?, 'gmail', 'email', 'e2', 'Budget approval needed', 'please approve the attached budget', ?, ?)`,
      ["gmail:e2", now, now],
    );
    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder: stubEmbedder("Xenova/all-MiniLM-L6-v2", 384, true),
    });

    await pipeline.embedItem({
      id: "gmail:e2",
      service: "gmail",
      type: "email",
      title: "Budget approval needed",
      body_preview: "please approve the attached budget",
    });
    const before = (
      db
        .query("SELECT chunk_text FROM embedding_chunk WHERE item_id = ?")
        .all("gmail:e2") as Array<{
        chunk_text: string;
      }>
    ).map((r) => r.chunk_text);
    expect(before.some((t) => t.includes("please approve"))).toBe(true);

    // Downgrade: body suppressed, but the title survives metadata_only — the
    // title-only re-embed path (pieces.length > 0) must still run and replace
    // the body-derived chunks, not just delete them.
    db.run("UPDATE item SET body_preview = NULL WHERE id = ?", ["gmail:e2"]);
    await pipeline.embedItem({
      id: "gmail:e2",
      service: "gmail",
      type: "email",
      title: "Budget approval needed",
      body_preview: null,
    });

    const after = (
      db
        .query("SELECT chunk_text FROM embedding_chunk WHERE item_id = ?")
        .all("gmail:e2") as Array<{
        chunk_text: string;
      }>
    ).map((r) => r.chunk_text);
    expect(after.length).toBeGreaterThanOrEqual(1);
    expect(after.some((t) => t.includes("Budget approval needed"))).toBe(true);
    expect(after.some((t) => t.includes("please approve"))).toBe(false);
    const vecCount = (db.query("SELECT COUNT(*) AS c FROM vec_items_384").get() as { c: number }).c;
    expect(vecCount).toBe(after.length);
  });
});
