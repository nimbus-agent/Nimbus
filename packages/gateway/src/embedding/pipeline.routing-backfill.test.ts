import { describe, expect, test } from "bun:test";
import type { Logger } from "pino";
import pino from "pino";
import { SqliteEmbeddingPipeline } from "./pipeline.ts";
import { freshDb, stubEmbedder, VEC_AVAILABLE } from "./testing/pipeline.test-helpers.ts";
import type { Embedder } from "./types.ts";

describe.skipIf(!VEC_AVAILABLE)("SqliteEmbeddingPipeline — dim awareness", () => {
  test("backfillForRoutingKeys with `in` scope only embeds matching items", async () => {
    const db = freshDb();
    const now = Date.now();
    const insertItem = (id: string, service: string, type: string) =>
      db.run(
        `INSERT INTO item (id, service, type, external_id, title, body_preview,
            modified_at, synced_at)
         VALUES (?, ?, ?, ?, 'T', NULL, ?, ?)`,
        [`${service}:${id}`, service, type, id, now, now],
      );
    insertItem("e1", "slack", "message");
    insertItem("e2", "github", "git_commit");
    insertItem("e3", "obsidian", "obsidian_note");

    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder: stubEmbedder("openai:text-embedding-3-small", 1536, false),
    });
    await pipeline.backfillForRoutingKeys({
      in: ["slack:message", "obsidian:obsidian_note"],
    });

    const ids = db
      .query(`SELECT DISTINCT item_id FROM embedding_chunk ORDER BY item_id`)
      .all() as Array<{ item_id: string }>;
    expect(ids.map((r) => r.item_id)).toEqual(["obsidian:e3", "slack:e1"]);
  });

  test("backfillForRoutingKeys with `notIn` scope skips matching items", async () => {
    const db = freshDb();
    const now = Date.now();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview,
          modified_at, synced_at)
       VALUES (?, 'slack', 'message', 'e1', 'T', NULL, ?, ?)`,
      ["slack:e1", now, now],
    );
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview,
          modified_at, synced_at)
       VALUES (?, 'github', 'git_commit', 'e2', 'T', NULL, ?, ?)`,
      ["github:e2", now, now],
    );
    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder: stubEmbedder("Xenova/all-MiniLM-L6-v2", 384, true),
    });
    await pipeline.backfillForRoutingKeys({ notIn: ["slack:message"] });
    const ids = db.query(`SELECT DISTINCT item_id FROM embedding_chunk`).all() as Array<{
      item_id: string;
    }>;
    expect(ids.map((r) => r.item_id)).toEqual(["github:e2"]);
  });

  test("backfillAll without onProgress callback (branch: optional call omitted)", async () => {
    const db = freshDb();
    const now = Date.now();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
       VALUES (?, 'github', 'issue', 'e1', 'title here', 'body', ?, ?)`,
      ["github:e1", now, now],
    );
    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder: stubEmbedder("Xenova/all-MiniLM-L6-v2", 384, true),
    });
    // Should not throw — onProgress is undefined, the optional call branch is taken
    await pipeline.backfillAll();
    const c = (db.query("SELECT COUNT(*) AS c FROM embedding_chunk").get() as { c: number }).c;
    expect(c).toBeGreaterThanOrEqual(1);
  });

  test("backfillAll catches and warns on per-item embed failure", async () => {
    const db = freshDb();
    const now = Date.now();
    // Use distinct modified_at so order is deterministic (DESC → ok1 first, bad1 second)
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
       VALUES (?, 'github', 'issue', 'ok1', 'another title', 'other body', ?, ?)`,
      ["github:ok1", now + 1000, now],
    );
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
       VALUES (?, 'github', 'issue', 'bad1', 'some title', 'some body', ?, ?)`,
      ["github:bad1", now, now],
    );

    // embedder succeeds for ok1 (first call), fails for bad1 (second call),
    // then bad1 is re-queried but since it still has no embedding it comes up
    // again — we succeed on subsequent calls to avoid an infinite loop.
    let embedCallCount = 0;
    const flakyEmbedder: Embedder = {
      model: "Xenova/all-MiniLM-L6-v2",
      dims: 384,
      isLocal: true,
      async embed(texts) {
        embedCallCount += 1;
        if (embedCallCount === 2) {
          throw new Error("network timeout");
        }
        return texts.map(() => new Float32Array(384));
      },
    };

    const warnMessages: unknown[] = [];
    const silentBase = pino({ level: "silent" });
    const spyLogger = {
      ...silentBase,
      warn(obj: unknown, _msg?: string) {
        warnMessages.push(obj);
      },
    } as unknown as Logger;

    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder: flakyEmbedder,
      logger: spyLogger,
      backfillBatchSize: 2,
    });

    const progress: Array<[number, number]> = [];
    await pipeline.backfillAll((done, total) => {
      progress.push([done, total]);
    });

    // The warn was called for the failing item
    expect(warnMessages.length).toBeGreaterThanOrEqual(1);
    // At least one item succeeded in being embedded
    const c = (db.query("SELECT COUNT(*) AS c FROM embedding_chunk").get() as { c: number }).c;
    expect(c).toBeGreaterThanOrEqual(1);
  });

  test("backfillForRoutingKeys with empty `in` array returns immediately (no DB reads)", async () => {
    const db = freshDb();
    const now = Date.now();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
       VALUES (?, 'slack', 'message', 'e1', 'hello', 'body', ?, ?)`,
      ["slack:e1", now, now],
    );
    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder: stubEmbedder("Xenova/all-MiniLM-L6-v2", 384, true),
    });
    // Empty `in` list → early return, nothing embedded
    await pipeline.backfillForRoutingKeys({ in: [] });
    const c = (db.query("SELECT COUNT(*) AS c FROM embedding_chunk").get() as { c: number }).c;
    expect(c).toBe(0);
  });

  test("backfillForRoutingKeys with empty `notIn` array falls back to backfillAll", async () => {
    const db = freshDb();
    const now = Date.now();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
       VALUES (?, 'slack', 'message', 'e1', 'hello', 'body', ?, ?)`,
      ["slack:e1", now, now],
    );
    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder: stubEmbedder("Xenova/all-MiniLM-L6-v2", 384, true),
    });
    // Empty `notIn` list → calls backfillAll (all items match)
    await pipeline.backfillForRoutingKeys({ notIn: [] });
    const c = (db.query("SELECT COUNT(*) AS c FROM embedding_chunk").get() as { c: number }).c;
    expect(c).toBeGreaterThanOrEqual(1);
  });

  test("backfillForRoutingKeys without onProgress callback (optional branch omitted)", async () => {
    const db = freshDb();
    const now = Date.now();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
       VALUES (?, 'slack', 'message', 'e1', 'hello', 'body', ?, ?)`,
      ["slack:e1", now, now],
    );
    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder: stubEmbedder("Xenova/all-MiniLM-L6-v2", 384, true),
    });
    // No onProgress — exercises the `onProgress?.()` branch where the call is skipped
    await pipeline.backfillForRoutingKeys({ in: ["slack:message"] });
    const c = (db.query("SELECT COUNT(*) AS c FROM embedding_chunk").get() as { c: number }).c;
    expect(c).toBeGreaterThanOrEqual(1);
  });

  test("backfillForRoutingKeys catch block: logs and continues on per-item failure", async () => {
    const db = freshDb();
    const now = Date.now();
    // ok1 has higher modified_at so it's processed first (DESC order)
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
       VALUES (?, 'slack', 'message', 'ok1', 'good title', 'body text', ?, ?)`,
      ["slack:ok1", now + 1000, now],
    );
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
       VALUES (?, 'slack', 'message', 'bad1', 'some title', 'body text', ?, ?)`,
      ["slack:bad1", now, now],
    );

    // ok1 succeeds (call 1), bad1 fails (call 2), bad1 re-queried but succeeds on call 3+
    let callIdx = 0;
    const flakyEmbedder: Embedder = {
      model: "Xenova/all-MiniLM-L6-v2",
      dims: 384,
      isLocal: true,
      async embed(texts) {
        callIdx += 1;
        if (callIdx === 2) {
          throw new Error("transient failure");
        }
        return texts.map(() => new Float32Array(384));
      },
    };

    const warnArgs: unknown[] = [];
    const silentBase = pino({ level: "silent" });
    const spyLogger = {
      ...silentBase,
      warn(obj: unknown, _msg?: string) {
        warnArgs.push(obj);
      },
    } as unknown as Logger;

    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder: flakyEmbedder,
      logger: spyLogger,
      backfillBatchSize: 2,
    });

    const progress: Array<[number, number]> = [];
    await pipeline.backfillForRoutingKeys({ in: ["slack:message"] }, (done, total) => {
      progress.push([done, total]);
    });

    expect(warnArgs.length).toBeGreaterThanOrEqual(1);
    // At least one item was embedded successfully
    const c = (db.query("SELECT COUNT(*) AS c FROM embedding_chunk").get() as { c: number }).c;
    expect(c).toBeGreaterThanOrEqual(1);
  });

  test("constructor accepts default backfillBatchSize (backfillBatchSize ?? DEFAULT_BACKFILL_BATCH branch)", async () => {
    const db = freshDb();
    // No backfillBatchSize provided → uses DEFAULT_BACKFILL_BATCH (50)
    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder: stubEmbedder("Xenova/all-MiniLM-L6-v2", 384, true),
    });
    // embeddingModel / embeddingDims accessors
    expect(pipeline.embeddingModel).toBe("Xenova/all-MiniLM-L6-v2");
    expect(pipeline.embeddingDims).toBe(384);
  });

  test("backfillAll caps in-flight embeds at backfillConcurrency", async () => {
    const db = freshDb();
    const now = Date.now();
    const ITEMS = 12;
    for (let i = 0; i < ITEMS; i++) {
      db.run(
        `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
         VALUES (?, 'github', 'issue', ?, ?, ?, ?, ?)`,
        [`github:c${i}`, `c${i}`, `title ${i}`, `body ${i}`, now - i, now],
      );
    }

    // An embedder that reports how many embed() calls overlap. With the whole
    // set in a single fetched batch, a naive Promise.all(rows.map(...)) would
    // drive this to ITEMS; the bounded runner must hold it at the cap.
    let inFlight = 0;
    let maxInFlight = 0;
    const CONCURRENCY = 3;
    const trackingEmbedder: Embedder = {
      model: "Xenova/all-MiniLM-L6-v2",
      dims: 384,
      isLocal: true,
      async embed(texts) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Bun.sleep(5); // hold the slot so concurrent calls actually overlap
        inFlight -= 1;
        return texts.map(() => new Float32Array(384));
      },
    };

    const pipeline = new SqliteEmbeddingPipeline({
      db,
      embedder: trackingEmbedder,
      backfillBatchSize: ITEMS, // whole set fetched as one batch
      backfillConcurrency: CONCURRENCY,
    });

    await pipeline.backfillAll();

    // Never exceeded the cap, and actually reached it (proves real parallelism,
    // not an accidental serialization).
    expect(maxInFlight).toBeLessThanOrEqual(CONCURRENCY);
    expect(maxInFlight).toBe(CONCURRENCY);
    const embedded = (
      db.query("SELECT COUNT(DISTINCT item_id) AS c FROM embedding_chunk").get() as { c: number }
    ).c;
    expect(embedded).toBe(ITEMS);
  });
});
