import { describe, expect, test } from "bun:test";
import pino from "pino";
import { isEmbeddingTimeoutError } from "./embedding-readiness.ts";
import { createLazyEmbeddingRuntime } from "./lazy-scheduler.ts";
import {
  fakeEmbedder,
  insertItem,
  makeHarness,
  silentLogger,
  VEC_AVAILABLE,
} from "./testing/lazy-scheduler.test-helpers.ts";
import type { Embedder } from "./types.ts";

describe.skipIf(!VEC_AVAILABLE)(
  "createLazyEmbeddingRuntime — happy path with preloadedEmbedder",
  () => {
    test("embedQuery returns the 384-dim vector when pipeline initializes", async () => {
      const h = makeHarness({ migrateTo: 30 });
      try {
        const runtime = createLazyEmbeddingRuntime(
          h.db,
          h.dataDir,
          silentLogger,
          h.toml,
          fakeEmbedder("local:test", 384, true),
        );
        const vec = await runtime.embedQuery("hello");
        expect(vec).toBeInstanceOf(Float32Array);
        expect(vec).toHaveLength(384);
        expect(runtime.getEmbeddingModel()).toBe("local:test");
        expect(runtime.getEmbeddingDims()).toBe(384);
      } finally {
        h.cleanup();
      }
      // First test in this block pays the one-time sqlite-vec extension cold-start;
      // on slow CI (Windows) that can exceed the 5 s default. Give it headroom.
    }, 30_000);

    // The `openai` provider's lazy runtime had no query bound: a stalled remote embed held the
    // search until the caller's IPC bound. Only the embed is bounded — the first-call pipeline
    // load is NOT, so a cold model load is never misreported as a query timeout.
    test("a stalled query embed REJECTS with the typed timeout (single and dual)", async () => {
      const h = makeHarness({ migrateTo: 30 });
      const KEY = "NIMBUS_EMBEDDING_QUERY_TIMEOUT_MS";
      const saved = process.env[KEY];
      process.env[KEY] = "40";
      try {
        let stall = false;
        const embedder: Embedder = {
          model: "local:stall",
          dims: 384,
          isLocal: true,
          embed: (texts: string[]) =>
            stall
              ? new Promise<Float32Array[]>(() => {})
              : Promise.resolve(texts.map(() => new Float32Array(384))),
        };
        const runtime = createLazyEmbeddingRuntime(h.db, h.dataDir, silentLogger, h.toml, embedder);
        // Load the pipeline first (unbounded, and fast here), THEN stall the query embeds.
        expect(await runtime.embedQuery("warm")).toBeInstanceOf(Float32Array);
        stall = true;
        const single: unknown = await runtime.embedQuery("q").then(
          () => "resolved",
          (e: unknown) => e,
        );
        expect(isEmbeddingTimeoutError(single)).toBe(true);
        const dual: unknown = await runtime.embedQueryDual("q").then(
          () => "resolved",
          (e: unknown) => e,
        );
        expect(isEmbeddingTimeoutError(dual)).toBe(true);
      } finally {
        if (saved === undefined) {
          Reflect.deleteProperty(process.env, KEY);
        } else {
          process.env[KEY] = saved;
        }
        h.cleanup();
      }
    }, 30_000);

    test("embedQueryDual with 384-dim pipeline returns vec384 populated, vec1536 null", async () => {
      const h = makeHarness({ migrateTo: 30 });
      try {
        const runtime = createLazyEmbeddingRuntime(
          h.db,
          h.dataDir,
          silentLogger,
          h.toml,
          fakeEmbedder("local:test", 384, true),
        );
        const dual = await runtime.embedQueryDual("hello");
        expect(dual.vec384).toBeInstanceOf(Float32Array);
        expect(dual.vec384).toHaveLength(384);
        expect(dual.model384).toBe("local:test");
        expect(dual.vec1536).toBeNull();
        expect(dual.model1536).toBeNull();
      } finally {
        h.cleanup();
      }
    });

    test("embedQueryDual with 1536-dim pipeline returns vec1536 populated, vec384 null", async () => {
      const h = makeHarness({ migrateTo: 30 });
      try {
        const runtime = createLazyEmbeddingRuntime(
          h.db,
          h.dataDir,
          silentLogger,
          h.toml,
          fakeEmbedder("openai:big", 1536, false),
        );
        const dual = await runtime.embedQueryDual("hello");
        expect(dual.vec1536).toBeInstanceOf(Float32Array);
        expect(dual.vec1536).toHaveLength(1536);
        expect(dual.model1536).toBe("openai:big");
        expect(dual.vec384).toBeNull();
        expect(dual.model384).toBeNull();
      } finally {
        h.cleanup();
      }
    });

    test("embedQueryDual returns all-null when the embedder yields no vectors", async () => {
      const h = makeHarness({ migrateTo: 30 });
      try {
        const emptyEmbedder: Embedder = {
          model: "empty",
          dims: 384,
          isLocal: true,
          async embed(): Promise<Float32Array[]> {
            return [];
          },
        };
        const runtime = createLazyEmbeddingRuntime(
          h.db,
          h.dataDir,
          silentLogger,
          h.toml,
          emptyEmbedder,
        );
        const dual = await runtime.embedQueryDual("hello");
        expect(dual).toEqual({ vec384: null, vec1536: null, model384: null, model1536: null });
      } finally {
        h.cleanup();
      }
    });

    test("scheduleItemEmbedding on a missing itemId is a silent no-op (after gate passes)", async () => {
      const h = makeHarness({ migrateTo: 30 });
      try {
        const runtime = createLazyEmbeddingRuntime(
          h.db,
          h.dataDir,
          silentLogger,
          h.toml,
          fakeEmbedder("local:test", 384, true),
        );
        runtime.scheduleItemEmbedding("not-in-db");
        await new Promise((r) => setTimeout(r, 60));
        const row = h.db.query("SELECT COUNT(*) AS c FROM embedding_chunk").get() as { c: number };
        expect(row.c).toBe(0);
      } finally {
        h.cleanup();
      }
    });

    test("scheduleItemEmbedding embeds a real item via the local pipeline", async () => {
      const h = makeHarness({ migrateTo: 30 });
      try {
        insertItem(h.db, "unit:item-1");
        const runtime = createLazyEmbeddingRuntime(
          h.db,
          h.dataDir,
          silentLogger,
          h.toml,
          fakeEmbedder("local:test", 384, true),
        );
        runtime.scheduleItemEmbedding("unit:item-1");
        await new Promise((r) => setTimeout(r, 100));
        const chunks = h.db
          .query("SELECT COUNT(*) AS c FROM embedding_chunk WHERE item_id = ?")
          .get("unit:item-1") as { c: number };
        expect(chunks.c).toBeGreaterThan(0);
      } finally {
        h.cleanup();
      }
    });

    test("scheduleItemEmbedding catches errors from embedItem and logs a warn", async () => {
      const h = makeHarness({ migrateTo: 30 });
      try {
        insertItem(h.db, "unit:item-2");
        const warned: Array<{ err: unknown; itemId: string }> = [];
        const warningLogger = pino(
          { level: "warn" },
          {
            write(chunk: string) {
              try {
                const j = JSON.parse(chunk) as { msg?: string; itemId?: string; err?: unknown };
                if (j.msg === "embedding item failed" && typeof j.itemId === "string") {
                  warned.push({ err: j.err, itemId: j.itemId });
                }
              } catch {
                /* skip non-JSON */
              }
            },
          },
        );
        const throwingEmbedder: Embedder = {
          model: "boom",
          dims: 384,
          isLocal: true,
          async embed(): Promise<Float32Array[]> {
            throw new Error("synthetic embed failure");
          },
        };
        const runtime = createLazyEmbeddingRuntime(
          h.db,
          h.dataDir,
          warningLogger,
          h.toml,
          throwingEmbedder,
        );
        runtime.scheduleItemEmbedding("unit:item-2");
        await new Promise((r) => setTimeout(r, 80));
        expect(warned.length).toBeGreaterThan(0);
        expect(warned[0]?.itemId).toBe("unit:item-2");
      } finally {
        h.cleanup();
      }
    });

    test("startBackgroundJobs runs backfill once and ignores subsequent calls", async () => {
      const h = makeHarness({ migrateTo: 30 });
      try {
        insertItem(h.db, "unit:bf-1");
        insertItem(h.db, "unit:bf-2");
        const runtime = createLazyEmbeddingRuntime(
          h.db,
          h.dataDir,
          silentLogger,
          h.toml,
          fakeEmbedder("local:test", 384, true),
        );
        runtime.startBackgroundJobs();
        runtime.startBackgroundJobs();
        await new Promise((r) => setTimeout(r, 150));
        const chunks = h.db.query("SELECT COUNT(*) AS c FROM embedding_chunk").get() as {
          c: number;
        };
        expect(chunks.c).toBeGreaterThan(0);
      } finally {
        h.cleanup();
      }
    });

    test("discloses the pass WHILE it backfills, and keeps the figure afterwards", async () => {
      // The defect this covers: a search running during this runtime's own backfill was told no pass
      // was active, so partial results read as complete. Proven against a real backfill, with an
      // embedder that blocks so the "during" window is observable rather than raced for.
      const h = makeHarness({ migrateTo: 30 });
      try {
        for (const id of ["unit:bf-a", "unit:bf-b", "unit:bf-c"]) insertItem(h.db, id);
        let release: (() => void) | undefined;
        const blocked = new Promise<void>((r) => {
          release = r;
        });
        let firstEmbed: (() => void) | undefined;
        const embedded = new Promise<void>((r) => {
          firstEmbed = r;
        });
        let calls = 0;
        const slow: Embedder = {
          model: "local:test",
          dims: 384,
          isLocal: true,
          async embed(texts: string[]): Promise<Float32Array[]> {
            calls += 1;
            if (calls === 2) {
              firstEmbed?.();
              await blocked;
            }
            return texts.map(() => new Float32Array(384));
          },
        };
        // One item per batch, so progress is reported before the blocking call — with the default
        // batch size all three items embed in a single call and no "during" window exists to observe.
        const runtime = createLazyEmbeddingRuntime(
          h.db,
          h.dataDir,
          silentLogger,
          { ...h.toml, backfillBatchSize: 1 },
          slow,
        );
        runtime.startBackgroundJobs();
        await embedded;
        const active = runtime.getActiveBackfillPass();
        expect(active).not.toBeNull();
        expect(active?.total).toBe(3);
        expect(active?.done).toBeGreaterThan(0);

        release?.();
        for (let i = 0; i < 100 && runtime.getActiveBackfillPass() !== null; i += 1) {
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(runtime.getActiveBackfillPass()).toBeNull();
        // Still reported by `nimbus status` after the pass ends — that is what `last` is for.
        expect(runtime.getBackfillProgress()).toEqual({ done: 3, total: 3 });
      } finally {
        h.cleanup();
      }
    });

    test("ensurePipeline caches the pipeline across sequential calls", async () => {
      const h = makeHarness({ migrateTo: 30 });
      try {
        const runtime = createLazyEmbeddingRuntime(
          h.db,
          h.dataDir,
          silentLogger,
          h.toml,
          fakeEmbedder("seq:test", 384, true),
        );
        const v1 = await runtime.embedQuery("first");
        const v2 = await runtime.embedQuery("second");
        expect(v1).toBeInstanceOf(Float32Array);
        expect(v2).toBeInstanceOf(Float32Array);
      } finally {
        h.cleanup();
      }
    });

    test("ensurePipeline is memoised — multiple concurrent calls share the same `loading` promise", async () => {
      const h = makeHarness({ migrateTo: 30 });
      try {
        let initCalls = 0;
        const slowEmbedder: Embedder = {
          model: "slow",
          dims: 384,
          isLocal: true,
          async embed(texts: string[]): Promise<Float32Array[]> {
            initCalls += 1;
            return texts.map(() => new Float32Array(384));
          },
        };
        const runtime = createLazyEmbeddingRuntime(
          h.db,
          h.dataDir,
          silentLogger,
          h.toml,
          slowEmbedder,
        );
        await Promise.all([
          runtime.embedQuery("a"),
          runtime.embedQuery("b"),
          runtime.embedQuery("c"),
        ]);
        expect(initCalls).toBe(3);
      } finally {
        h.cleanup();
      }
    });
  },
);
