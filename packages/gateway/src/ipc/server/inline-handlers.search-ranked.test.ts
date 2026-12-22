import { describe, expect, test } from "bun:test";
import {
  EMBEDDING_WARMING_CODE,
  EMBEDDING_WARMING_RPC_CODE,
  type EmbeddingReadiness,
} from "../../embedding/embedding-readiness.ts";
import { rpcIndexSearchRanked } from "./inline-handlers.ts";
import { RpcMethodError } from "./rpc-error.ts";
import {
  makeCtx,
  readiness,
  setupInlineHandlersTests,
} from "./testing/inline-handlers.test-helpers.ts";

const { makeIndex } = setupInlineHandlersTests();

describe("rpcIndexSearchRanked — the opt-in retrieval envelope", () => {
  // `@nimbus-dev/client` 0.17.3 asserts `index.searchRanked` returns an ARRAY and forwards only six
  // named params, so an unconditional envelope would make every published client throw. The
  // disclosure is therefore opt-in on the wire — and ONLY on the wire; in-process callers always
  // get it from `searchRankedAsync`.
  test("without `envelope: true` the wire shape is the bare array it has always been", async () => {
    const ctx = makeCtx({ localIndex: makeIndex() });
    const r = await rpcIndexSearchRanked(ctx, { name: "alpha" });
    expect(Array.isArray(r)).toBe(true);
    const notTrue = await rpcIndexSearchRanked(ctx, { name: "alpha", envelope: "yes" });
    expect(Array.isArray(notTrue)).toBe(true);
  });

  test("`envelope: true` returns items, the retrieval block, and the gateway's own notes", async () => {
    const ctx = makeCtx({ localIndex: makeIndex() });
    const r = (await rpcIndexSearchRanked(ctx, { name: "alpha", envelope: true })) as {
      items: unknown;
      retrieval: unknown;
      notes: unknown;
    };
    expect(Array.isArray(r.items)).toBe(true);
    // No embedding runtime is wired in this ctx — and the envelope says so rather than hiding it.
    expect(r.retrieval).toEqual({
      vectorRanked: false,
      reason: "no_embedding_runtime",
      partial: null,
      backfill: null,
    });
    expect(r.notes).toEqual([
      "semantic ranking unavailable (embeddings are disabled or did not start) — keyword-only results",
    ]);
  });
});

describe("rpcIndexSearchRanked — param validation", () => {
  test("no localIndex -> -32603", async () => {
    const ctx = makeCtx();
    await expect(rpcIndexSearchRanked(ctx, {})).rejects.toThrow(/Local index is not available/);
  });

  test("non-record params -> -32602", async () => {
    const ctx = makeCtx({ localIndex: makeIndex() });
    await expect(rpcIndexSearchRanked(ctx, null)).rejects.toThrow(/Invalid params/);
  });

  test("empty params resolve to defaults and return an array", async () => {
    const ctx = makeCtx({ localIndex: makeIndex() });
    const r = await rpcIndexSearchRanked(ctx, {});
    expect(r).toBeDefined();
  });

  test("limit / contextChunks / semantic / service / itemType / name parse-through", async () => {
    const ctx = makeCtx({ localIndex: makeIndex() });
    const r = await rpcIndexSearchRanked(ctx, {
      name: "alpha",
      service: "github",
      itemType: "pr",
      limit: 1.9,
      semantic: false,
      contextChunks: 9.9,
    });
    expect(r).toBeDefined();
  });

  test("non-finite limit + contextChunks fall back to defaults", async () => {
    const ctx = makeCtx({ localIndex: makeIndex() });
    const r = await rpcIndexSearchRanked(ctx, {
      limit: Number.POSITIVE_INFINITY,
      contextChunks: Number.NaN,
    });
    expect(r).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// #928 — the gateway binds before the embedding model is loaded, so a semantic query can
// arrive while there are no vectors yet. It must say so, not return a lexical-only result
// the caller reads as a complete answer.
// ---------------------------------------------------------------------------

describe("rpcIndexSearchRanked — embedding warm-up (false-green guard)", () => {
  test("a semantic query while WARMING returns the typed warming condition, not []", async () => {
    const ctx = makeCtx({
      localIndex: makeIndex(),
      embeddingReadiness: () => readiness({ state: "warming", elapsedMs: 12_000, download: null }),
    });
    // The index is empty, so the unguarded path resolves to `[]` — a false green that is
    // indistinguishable from "searched everything, found nothing".
    let resolved: unknown = "not-called";
    let thrown: unknown;
    try {
      resolved = await rpcIndexSearchRanked(ctx, { name: "who owns billing" });
    } catch (err) {
      thrown = err;
    }
    expect(resolved).toBe("not-called");
    expect(thrown).toBeInstanceOf(RpcMethodError);
    const rpcErr = thrown as RpcMethodError;
    expect(rpcErr.rpcCode).toBe(EMBEDDING_WARMING_RPC_CODE);
    expect(rpcErr.message).toContain("warming up");
    const data = rpcErr.rpcData;
    expect(data).toBeDefined();
    expect(data?.["code"]).toBe(EMBEDDING_WARMING_CODE);
    const wire = data?.["readiness"] as EmbeddingReadiness;
    expect(wire.state).toBe("warming");
    expect(wire.elapsedMs).toBe(12_000);
  });

  test("download progress rides along so a client can show real progress", async () => {
    const ctx = makeCtx({
      localIndex: makeIndex(),
      embeddingReadiness: () =>
        readiness({
          state: "warming",
          download: { file: "model.onnx", loadedBytes: 45, totalBytes: 90, percent: 50 },
        }),
    });
    const err = (await rpcIndexSearchRanked(ctx, { name: "q" }).catch(
      (e: unknown) => e,
    )) as RpcMethodError;
    expect(err.message).toContain("model.onnx");
    expect(err.message).toContain("50%");
  });

  test("an explicitly NON-semantic query is served while warming (keyword-only, honestly)", async () => {
    const ctx = makeCtx({
      localIndex: makeIndex(),
      embeddingReadiness: () => readiness({ state: "warming" }),
    });
    const r = await rpcIndexSearchRanked(ctx, { name: "q", semantic: false });
    expect(Array.isArray(r)).toBe(true);
  });

  test("ready / disabled / unavailable all serve normally — only WARMING is transient", async () => {
    for (const state of ["ready", "disabled", "unavailable"] as const) {
      const ctx = makeCtx({
        localIndex: makeIndex(),
        embeddingReadiness: () => readiness({ state }),
      });
      const r = await rpcIndexSearchRanked(ctx, { name: "q" });
      expect(Array.isArray(r)).toBe(true);
    }
  });

  test("no readiness provider wired -> unchanged behaviour", async () => {
    const ctx = makeCtx({ localIndex: makeIndex() });
    const r = await rpcIndexSearchRanked(ctx, { name: "q" });
    expect(Array.isArray(r)).toBe(true);
  });
});
