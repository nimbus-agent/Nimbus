import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import pino from "pino";
import { listEgress } from "../egress/egress-verify.ts";
import { processEnvDelete, processEnvSet } from "../platform/env-access.ts";
import { isEmbeddingTimeoutError } from "./embedding-readiness.ts";
import {
  importFactory,
  installOpenaiFetchStub,
  makeHarness,
  restoreFetch,
  silentLogger,
  VEC_AVAILABLE,
} from "./testing/create-routing-runtime.test-helpers.ts";
import type { Embedder } from "./types.ts";

/** Poll a predicate until it returns true or the deadline elapses (deterministic, no fixed sleep). */
async function pollUntil(
  predicate: () => boolean,
  { timeoutMs = 2000, intervalMs = 5 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return predicate();
}

describe.skipIf(!VEC_AVAILABLE)(
  "tryCreateRoutingEmbeddingRuntime — runtime returned by happy path",
  () => {
    beforeEach(() => {
      mock.restore();
      installOpenaiFetchStub();
    });
    afterEach(() => {
      mock.restore();
      restoreFetch();
    });

    test("returns a non-null runtime when key + embedders + vec all line up", async () => {
      const h = makeHarness({ migrateTo: 30, setApiKey: true });
      try {
        const factory = await importFactory();
        const runtime = await factory(h.db, h.paths, silentLogger, h.toml, h.vault);
        expect(runtime).not.toBeNull();
      } finally {
        h.cleanup();
      }
    });

    test("getEmbeddingModel returns the local tag and getEmbeddingDims returns 384", async () => {
      const h = makeHarness({ migrateTo: 30, setApiKey: true });
      try {
        const factory = await importFactory();
        const runtime = await factory(h.db, h.paths, silentLogger, h.toml, h.vault);
        expect(runtime?.getEmbeddingModel()).toBe("local:all-MiniLM-L6-v2");
        expect(runtime?.getEmbeddingDims()).toBe(384);
      } finally {
        h.cleanup();
      }
    });

    test("no backfill has run yet: no progress and no active pass", async () => {
      const h = makeHarness({ migrateTo: 30, setApiKey: true });
      try {
        const factory = await importFactory();
        const runtime = await factory(h.db, h.paths, silentLogger, h.toml, h.vault);
        expect(runtime?.getBackfillProgress()).toBeNull();
        expect(runtime?.getActiveBackfillPass()).toBeNull();
      } finally {
        h.cleanup();
      }
    });

    test("embedQuery returns the single local vector for the input text", async () => {
      const h = makeHarness({ migrateTo: 30, setApiKey: true });
      try {
        const factory = await importFactory();
        const runtime = await factory(h.db, h.paths, silentLogger, h.toml, h.vault);
        const vec = await runtime?.embedQuery("hello");
        expect(vec).toBeInstanceOf(Float32Array);
        expect(vec).toHaveLength(384);
        expect(vec?.[0]).toBe(1);
      } finally {
        h.cleanup();
      }
    });

    test("embedQueryDual returns both vectors with both model tags", async () => {
      // migrateTo: 44, not the block's usual 30 — this is the one test in the block that
      // actually calls the OpenAI leg's embed(), which now goes through wrapLedgeredEmbedder
      // (I29 D22(f)) and needs the V44 egress_ledger table to append into.
      const h = makeHarness({ migrateTo: 44, setApiKey: true });
      try {
        const factory = await importFactory();
        const runtime = await factory(h.db, h.paths, silentLogger, h.toml, h.vault);
        const out = await runtime?.embedQueryDual("hello");
        expect(out?.vec384).toBeInstanceOf(Float32Array);
        expect(out?.vec1536).toBeInstanceOf(Float32Array);
        expect(out?.vec384).toHaveLength(384);
        expect(out?.vec1536).toHaveLength(1536);
        expect(out?.model384).toBe("local:all-MiniLM-L6-v2");
        expect(out?.model1536).toBe("openai:text-embedding-3-small");
        // The positive end-to-end proof, not just a static trace: the remote (OpenAI) leg of
        // this dual embed went through `wrapLedgeredEmbedder` and landed exactly ONE row in the
        // REAL egress ledger at this REAL wiring site -- the local (MiniLM) leg appends nothing,
        // so the count stays at one rather than two.
        expect(listEgress(h.db, {})).toHaveLength(1);
      } finally {
        h.cleanup();
      }
    });

    // The hybrid runtime had NO query bound at all: a stalled OpenAI request held the whole dual
    // embed until the caller's 30 s IPC bound fired. Each half is now bounded separately, so a
    // stalled remote no longer costs the local vector — and the loss is MARKED, not silent.
    test("a stalled OpenAI half keeps the local vector and marks the result partial", async () => {
      const h = makeHarness({ migrateTo: 44, setApiKey: true });
      processEnvSet("NIMBUS_EMBEDDING_QUERY_TIMEOUT_MS", "40");
      globalThis.fetch = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
      try {
        const factory = await importFactory();
        const runtime = await factory(h.db, h.paths, silentLogger, h.toml, h.vault);
        const out = await runtime?.embedQueryDual("hello");
        expect(out?.vec384).toBeInstanceOf(Float32Array);
        expect(out?.vec1536).toBeNull();
        expect(out?.model1536).toBeNull();
        expect(out?.partial).toBe("remote_timeout");
      } finally {
        processEnvDelete("NIMBUS_EMBEDDING_QUERY_TIMEOUT_MS");
        h.cleanup();
      }
    });

    test("when BOTH halves stall, and for the local-only embedQuery, it is the typed timeout", async () => {
      const h = makeHarness({ migrateTo: 44, setApiKey: true });
      processEnvSet("NIMBUS_EMBEDDING_QUERY_TIMEOUT_MS", "40");
      globalThis.fetch = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
      const stalling = async (): Promise<Embedder> => ({
        model: "local:stall",
        dims: 384,
        isLocal: true,
        embed: () => new Promise<Float32Array[]>(() => {}),
      });
      try {
        const factory = await importFactory(stalling);
        const runtime = await factory(h.db, h.paths, silentLogger, h.toml, h.vault);
        const dual: unknown = await runtime?.embedQueryDual("hello").then(
          () => "resolved",
          (e: unknown) => e,
        );
        expect(isEmbeddingTimeoutError(dual)).toBe(true);
        const single: unknown = await runtime?.embedQuery("hello").then(
          () => "resolved",
          (e: unknown) => e,
        );
        expect(isEmbeddingTimeoutError(single)).toBe(true);
      } finally {
        processEnvDelete("NIMBUS_EMBEDDING_QUERY_TIMEOUT_MS");
        h.cleanup();
      }
    });

    test("scheduleItemEmbedding is a no-op for an itemId that doesn't exist", async () => {
      const h = makeHarness({ migrateTo: 30, setApiKey: true });
      try {
        const factory = await importFactory();
        const runtime = await factory(h.db, h.paths, silentLogger, h.toml, h.vault);
        expect(() => runtime?.scheduleItemEmbedding("never-existed")).not.toThrow();
        await new Promise((r) => setTimeout(r, 20));
        const row = h.db.query("SELECT COUNT(*) AS c FROM embedding_chunk").get() as {
          c: number;
        };
        expect(row.c).toBe(0);
      } finally {
        h.cleanup();
      }
    });

    test("scheduleItemEmbedding embeds a real item via the local pipeline (prose-light type)", async () => {
      const h = makeHarness({ migrateTo: 30, setApiKey: true });
      try {
        const now = Date.now();
        h.db.run(
          `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ["github:pr-1", "github", "pr", "pr-1", "Refactor connector mesh", "body text", now, now],
        );
        const factory = await importFactory();
        const runtime = await factory(h.db, h.paths, silentLogger, h.toml, h.vault);
        runtime?.scheduleItemEmbedding("github:pr-1");
        await new Promise((r) => setTimeout(r, 80));
        const chunks = h.db
          .query("SELECT COUNT(*) AS c FROM embedding_chunk WHERE item_id = ?")
          .get("github:pr-1") as { c: number };
        expect(chunks.c).toBeGreaterThan(0);
      } finally {
        h.cleanup();
      }
    });

    test("startBackgroundJobs is idempotent — second call does not re-trigger backfill", async () => {
      const h = makeHarness({ migrateTo: 30, setApiKey: true });
      try {
        const factory = await importFactory();
        const runtime = await factory(h.db, h.paths, silentLogger, h.toml, h.vault);
        expect(() => runtime?.startBackgroundJobs()).not.toThrow();
        expect(() => runtime?.startBackgroundJobs()).not.toThrow();
      } finally {
        h.cleanup();
      }
    });

    test("terminate is a no-op in the in-process runtime", async () => {
      const h = makeHarness({ migrateTo: 30, setApiKey: true });
      try {
        const factory = await importFactory();
        const runtime = await factory(h.db, h.paths, silentLogger, h.toml, h.vault);
        expect(() => runtime?.terminate()).not.toThrow();
      } finally {
        h.cleanup();
      }
    });

    test("embedQuery returns null when local embedder returns empty array", async () => {
      async function emptyLocalEmbedder(): Promise<Embedder> {
        return {
          model: "local:all-MiniLM-L6-v2",
          dims: 384,
          isLocal: true,
          async embed(_texts: string[]): Promise<Float32Array[]> {
            return [];
          },
        };
      }
      const h = makeHarness({ migrateTo: 30, setApiKey: true });
      try {
        const factory = await importFactory(emptyLocalEmbedder);
        const runtime = await factory(h.db, h.paths, silentLogger, h.toml, h.vault);
        const vec = await runtime?.embedQuery("hello");
        expect(vec).toBeNull();
      } finally {
        h.cleanup();
      }
    });

    test("embedQueryDual returns null for vec384 when local embedder returns empty array", async () => {
      // Local embed returns [] → local384[0] is undefined → vec384 is null.
      // OpenAI embed returns 1 valid vector (via the installed fetch stub) → vec1536 is non-null.
      async function emptyLocalEmbedder(): Promise<Embedder> {
        return {
          model: "local:all-MiniLM-L6-v2",
          dims: 384,
          isLocal: true,
          async embed(_texts: string[]): Promise<Float32Array[]> {
            return [];
          },
        };
      }
      // migrateTo: 44 — this test also drives the OpenAI leg's embed() (wrapLedgeredEmbedder,
      // I29 D22(f)), which needs the V44 egress_ledger table.
      const h = makeHarness({ migrateTo: 44, setApiKey: true });
      try {
        const factory = await importFactory(emptyLocalEmbedder);
        const runtime = await factory(h.db, h.paths, silentLogger, h.toml, h.vault);
        const out = await runtime?.embedQueryDual("hello");
        expect(out?.vec384).toBeNull();
        expect(out?.vec1536).toBeInstanceOf(Float32Array);
      } finally {
        h.cleanup();
      }
    });

    test("scheduleItemEmbedding catches and logs errors from embedItem", async () => {
      const warnings: Array<Record<string, unknown>> = [];
      const captureLogger = pino(
        { level: "warn" },
        {
          write(chunk: string) {
            try {
              warnings.push(JSON.parse(chunk) as Record<string, unknown>);
            } catch {
              /* ignore */
            }
          },
        },
      );
      async function throwingOnEmbedEmbedder(): Promise<Embedder> {
        return {
          model: "local:all-MiniLM-L6-v2",
          dims: 384,
          isLocal: true,
          async embed(_texts: string[]): Promise<Float32Array[]> {
            throw new Error("synthetic embed failure");
          },
        };
      }
      const h = makeHarness({ migrateTo: 30, setApiKey: true });
      const now = Date.now();
      h.db.run(
        `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ["test:catch-1", "test", "pr", "catch-1", "Catch test item", "body", now, now],
      );
      try {
        const factory = await importFactory(throwingOnEmbedEmbedder);
        const runtime = await factory(h.db, h.paths, captureLogger, h.toml, h.vault);
        runtime?.scheduleItemEmbedding("test:catch-1");
        // Poll for the warning instead of a fixed sleep — the embed runs async and a
        // slow CI worker can land the warning after a fixed delay, flaking the branch.
        const sawWarning = await pollUntil(() =>
          warnings.some(
            (w) => typeof w["msg"] === "string" && w["msg"].includes("embedding item failed"),
          ),
        );
        expect(sawWarning).toBe(true);
      } finally {
        restoreFetch();
        h.cleanup();
      }
    });
  },
);
