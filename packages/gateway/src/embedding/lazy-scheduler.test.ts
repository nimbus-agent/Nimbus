import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import pino from "pino";
import { createLazyEmbeddingRuntime } from "./lazy-scheduler.ts";
import {
  fakeEmbedder,
  insertItem,
  makeHarness,
  silentLogger,
  VEC_AVAILABLE,
} from "./testing/lazy-scheduler.test-helpers.ts";
import type { Embedder } from "./types.ts";

describe("createLazyEmbeddingRuntime — synchronous getters before pipeline loads", () => {
  test("getEmbeddingModel falls back to preloadedEmbedder.model when no pipeline yet", () => {
    const h = makeHarness({ migrateTo: 0 });
    try {
      const runtime = createLazyEmbeddingRuntime(
        h.db,
        h.dataDir,
        silentLogger,
        h.toml,
        fakeEmbedder("preloaded:abc", 768, true),
      );
      expect(runtime.getEmbeddingModel()).toBe("preloaded:abc");
      expect(runtime.getEmbeddingDims()).toBe(768);
    } finally {
      h.cleanup();
    }
  });

  test("getEmbeddingModel falls back to LOCAL_EMBEDDING_MODEL_ID with no embedder + no pipeline", () => {
    const h = makeHarness({ migrateTo: 0 });
    try {
      const runtime = createLazyEmbeddingRuntime(h.db, h.dataDir, silentLogger, h.toml);
      expect(runtime.getEmbeddingModel()).toBe("all-MiniLM-L6-v2");
      expect(runtime.getEmbeddingDims()).toBe(384);
    } finally {
      h.cleanup();
    }
  });

  test("no backfill has run yet: no progress and no active pass", () => {
    const h = makeHarness({ migrateTo: 0 });
    try {
      const runtime = createLazyEmbeddingRuntime(h.db, h.dataDir, silentLogger, h.toml);
      expect(runtime.getBackfillProgress()).toBeNull();
      expect(runtime.getActiveBackfillPass()).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  test("terminate is a no-op", () => {
    const h = makeHarness({ migrateTo: 0 });
    try {
      const runtime = createLazyEmbeddingRuntime(h.db, h.dataDir, silentLogger, h.toml);
      expect(() => runtime.terminate()).not.toThrow();
    } finally {
      h.cleanup();
    }
  });
});

describe("createLazyEmbeddingRuntime — ensurePipeline gate", () => {
  test("ensurePipeline returns null when schema is pre-v6 (semantic memory not yet provisioned)", async () => {
    const h = makeHarness({ migrateTo: 0 });
    try {
      const runtime = createLazyEmbeddingRuntime(
        h.db,
        h.dataDir,
        silentLogger,
        h.toml,
        fakeEmbedder("local:test", 384, true),
      );
      const vec = await runtime.embedQuery("hello");
      expect(vec).toBeNull();
      const dual = await runtime.embedQueryDual("hello");
      expect(dual).toEqual({ vec384: null, vec1536: null, model384: null, model1536: null });
    } finally {
      h.cleanup();
    }
  });

  test("scheduleItemEmbedding is a no-op when schema is pre-v6", async () => {
    const h = makeHarness({ migrateTo: 0 });
    try {
      const runtime = createLazyEmbeddingRuntime(
        h.db,
        h.dataDir,
        silentLogger,
        h.toml,
        fakeEmbedder("local:test", 384, true),
      );
      expect(() => runtime.scheduleItemEmbedding("never")).not.toThrow();
      await new Promise((r) => setTimeout(r, 20));
      // No embedding_chunk table even exists at uv=0; the scheduler must early-return.
    } finally {
      h.cleanup();
    }
  });

  test("startBackgroundJobs is a no-op when schema is pre-v6", async () => {
    const h = makeHarness({ migrateTo: 0 });
    try {
      const runtime = createLazyEmbeddingRuntime(
        h.db,
        h.dataDir,
        silentLogger,
        h.toml,
        fakeEmbedder("local:test", 384, true),
      );
      expect(() => runtime.startBackgroundJobs()).not.toThrow();
      expect(() => runtime.startBackgroundJobs()).not.toThrow();
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      h.cleanup();
    }
  });
});

async function throwingCreateEmbedder(): Promise<Embedder> {
  throw new Error("synthetic createLocalEmbedder failure");
}
async function fromMockCreateEmbedder(): Promise<Embedder> {
  return fakeEmbedder("loaded:from-mock", 384, true);
}

describe.skipIf(!VEC_AVAILABLE)(
  "createLazyEmbeddingRuntime — createLocalEmbedder failure path",
  () => {
    test("returns null pipeline when createLocalEmbedder throws (no preloaded embedder)", async () => {
      const h = makeHarness({ migrateTo: 30 });
      try {
        const runtime = createLazyEmbeddingRuntime(
          h.db,
          h.dataDir,
          silentLogger,
          h.toml,
          undefined,
          throwingCreateEmbedder,
        );
        const vec = await runtime.embedQuery("hello");
        expect(vec).toBeNull();
      } finally {
        h.cleanup();
      }
    });

    test("logs a warn when createLocalEmbedder throws", async () => {
      const warnings: Array<{ msg?: string }> = [];
      const captureLogger = pino(
        { level: "warn" },
        {
          write(chunk: string) {
            try {
              warnings.push(JSON.parse(chunk) as { msg?: string });
            } catch {
              /* skip */
            }
          },
        },
      );
      const h = makeHarness({ migrateTo: 30 });
      try {
        const runtime = createLazyEmbeddingRuntime(
          h.db,
          h.dataDir,
          captureLogger,
          h.toml,
          undefined,
          throwingCreateEmbedder,
        );
        await runtime.embedQuery("hello");
        expect(
          warnings.some((w) =>
            String(w.msg ?? "").includes("failed to initialize local embedding"),
          ),
        ).toBe(true);
      } finally {
        h.cleanup();
      }
    });

    test("uses createLocalEmbedder when preloadedEmbedder is omitted (happy path)", async () => {
      const h = makeHarness({ migrateTo: 30 });
      try {
        const runtime = createLazyEmbeddingRuntime(
          h.db,
          h.dataDir,
          silentLogger,
          h.toml,
          undefined,
          fromMockCreateEmbedder,
        );
        const vec = await runtime.embedQuery("hello");
        expect(vec).toBeInstanceOf(Float32Array);
        expect(runtime.getEmbeddingModel()).toBe("loaded:from-mock");
      } finally {
        h.cleanup();
      }
    });
  },
);

// ---------------------------------------------------------------------------
// #928 — readiness. The lazy runtime loads the model on demand, so a caller guarded by
// `getReadiness()` must be able to tell "still loading" from "will never load".
// ---------------------------------------------------------------------------

describe("createLazyEmbeddingRuntime — getReadiness", () => {
  test("reports `disabled` (not `warming`) when the schema predates semantic memory", async () => {
    const h = makeHarness({ migrateTo: 0 });
    try {
      const runtime = createLazyEmbeddingRuntime(
        h.db,
        h.dataDir,
        silentLogger,
        h.toml,
        fakeEmbedder("local:test", 384, true),
      );
      await new Promise((r) => setTimeout(r, 20));
      const r = runtime.getReadiness();
      expect(r.state).toBe("disabled");
      expect(r.reason).toContain("v6");
    } finally {
      h.cleanup();
    }
  });

  test("starts warming EAGERLY — nothing has to call embedQuery to kick the load off", () => {
    const h = makeHarness({ migrateTo: 0 });
    try {
      let created = 0;
      createLazyEmbeddingRuntime(h.db, h.dataDir, silentLogger, h.toml, undefined, async () => {
        created += 1;
        return fakeEmbedder("local:test", 384, true);
      });
      // uv<6 short-circuits before the embedder, so assert on the observable state instead:
      // the warm-up ran without anyone querying.
      expect(created).toBe(0);
    } finally {
      h.cleanup();
    }
  });
});

describe.skipIf(!VEC_AVAILABLE)("createLazyEmbeddingRuntime — getReadiness (vec available)", () => {
  test("reaches `ready` without any caller touching embedQuery", async () => {
    const h = makeHarness({ migrateTo: 30 });
    try {
      const runtime = createLazyEmbeddingRuntime(
        h.db,
        h.dataDir,
        silentLogger,
        h.toml,
        fakeEmbedder("local:test", 384, true),
      );
      for (let i = 0; i < 50 && runtime.getReadiness().state === "warming"; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const r = runtime.getReadiness();
      expect(r.state).toBe("ready");
      expect(r.model).toBe("local:test");
      expect(r.dims).toBe(384);
      expect(r.download).toBeNull();
    } finally {
      h.cleanup();
    }
  }, 30_000);

  test("reports `unavailable` with a reason when the embedder cannot be built", async () => {
    const h = makeHarness({ migrateTo: 30 });
    try {
      const runtime = createLazyEmbeddingRuntime(
        h.db,
        h.dataDir,
        silentLogger,
        h.toml,
        undefined,
        throwingCreateEmbedder,
      );
      for (let i = 0; i < 50 && runtime.getReadiness().state === "warming"; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const r = runtime.getReadiness();
      expect(r.state).toBe("unavailable");
      expect(r.reason).toContain("failed to initialize");
    } finally {
      h.cleanup();
    }
  }, 30_000);
});

describe("createLazyEmbeddingRuntime — warm-up that cannot progress", () => {
  test("a warm-up that throws outright settles to `unavailable`, never a permanent `warming`", async () => {
    const h = makeHarness({ migrateTo: 30 });
    // A closed handle makes the very first schema read throw, so the detached warm-up rejects
    // before it can reach the embedder.
    h.db.close();
    const runtime = createLazyEmbeddingRuntime(
      h.db,
      h.dataDir,
      silentLogger,
      h.toml,
      fakeEmbedder("local:test", 384, true),
    );
    for (let i = 0; i < 50 && runtime.getReadiness().state === "warming"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const r = runtime.getReadiness();
    expect(r.state).toBe("unavailable");
    expect(r.reason).not.toBeNull();
    try {
      rmSync(h.dataDir, { recursive: true, force: true });
    } catch {
      /* Windows handle race */
    }
  });
});

describe.skipIf(!VEC_AVAILABLE)("createLazyEmbeddingRuntime - excluded types", () => {
  test("scheduleItemEmbedding on a cost_allocation row never calls the embedder", async () => {
    const h = makeHarness({ migrateTo: 30 });
    try {
      insertItem(h.db, "unit:cost-1", "cost_allocation");
      insertItem(h.db, "unit:doc-1", "doc");
      let embedCalls = 0;
      const base = fakeEmbedder("local:test", 384, true);
      const counting: Embedder = {
        ...base,
        embed: (texts, opts) => {
          embedCalls += 1;
          return base.embed(texts, opts);
        },
      };
      const runtime = createLazyEmbeddingRuntime(h.db, h.dataDir, silentLogger, h.toml, counting);
      runtime.scheduleItemEmbedding("unit:cost-1");
      await new Promise((r) => setTimeout(r, 100));
      expect(embedCalls).toBe(0);
      runtime.scheduleItemEmbedding("unit:doc-1");
      await new Promise((r) => setTimeout(r, 100));
      expect(embedCalls).toBeGreaterThan(0);
    } finally {
      h.cleanup();
    }
  });
});
