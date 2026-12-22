import { describe, expect, it } from "bun:test";
import type { EmbeddingWorkerSetup } from "./embedding-worker-core.ts";
import {
  initReadyCore,
  makePipeline,
  postsOfType,
  setupEmbeddingWorkerCoreTests,
} from "./testing/embedding-worker-core.test-helpers.ts";

const { makeDb } = setupEmbeddingWorkerCoreTests();

describe("EmbeddingWorkerCore", () => {
  it("cancel_embed BEFORE the embed starts skips the work entirely (#1535 follow-up)", async () => {
    // The only real saving on this side: a request still waiting its turn is never embedded.
    const db = makeDb();
    let embedCalls = 0;
    const setup: EmbeddingWorkerSetup = async () => ({
      db,
      pipeline: makePipeline({
        embedTexts: async () => {
          embedCalls += 1;
          return [new Float32Array([1])];
        },
      }),
    });
    const { core, posts } = await initReadyCore(setup);

    core.handleMessage({ type: "cancel_embed", id: "req-cancelled" });
    core.handleMessage({ type: "embed_texts", id: "req-cancelled", texts: ["a"] });
    await core.idle();

    expect(embedCalls).toBe(0);
    expect(postsOfType(posts, "embed_texts_result")).toHaveLength(0);
  });

  it("cancel_embed DURING an embed suppresses the reply (inference itself cannot be stopped)", async () => {
    const db = makeDb();
    let release: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      release = resolve;
    });
    let embedCalls = 0;
    const setup: EmbeddingWorkerSetup = async () => ({
      db,
      pipeline: makePipeline({
        embedTexts: async () => {
          embedCalls += 1;
          await started;
          return [new Float32Array([1])];
        },
      }),
    });
    const { core, posts } = await initReadyCore(setup);

    core.handleMessage({ type: "embed_texts", id: "req-mid", texts: ["a"] });
    // The embed is running; the cancel cannot stop it, so the honest claim is only that its result
    // is not posted to a main thread that has already given up.
    core.handleMessage({ type: "cancel_embed", id: "req-mid" });
    release?.();
    await core.idle();

    expect(embedCalls).toBe(1);
    expect(postsOfType(posts, "embed_texts_result")).toHaveLength(0);
  });

  it("a cancel for one id does not suppress another request's result", async () => {
    const db = makeDb();
    const setup: EmbeddingWorkerSetup = async () => ({
      db,
      pipeline: makePipeline({ embedTexts: async () => [new Float32Array([1])] }),
    });
    const { core, posts } = await initReadyCore(setup);

    core.handleMessage({ type: "cancel_embed", id: "other" });
    core.handleMessage({ type: "embed_texts", id: "req-live", texts: ["a"] });
    await core.idle();

    const results = postsOfType(posts, "embed_texts_result");
    expect(results).toHaveLength(1);
    expect(results[0]?.["id"]).toBe("req-live");
  });

  it("a cancelled id is consumed, so a later request reusing it is not suppressed", async () => {
    const db = makeDb();
    const setup: EmbeddingWorkerSetup = async () => ({
      db,
      pipeline: makePipeline({ embedTexts: async () => [new Float32Array([1])] }),
    });
    const { core, posts } = await initReadyCore(setup);

    core.handleMessage({ type: "cancel_embed", id: "reused" });
    core.handleMessage({ type: "embed_texts", id: "reused", texts: ["a"] });
    await core.idle();
    core.handleMessage({ type: "embed_texts", id: "reused", texts: ["b"] });
    await core.idle();

    const results = postsOfType(posts, "embed_texts_result");
    expect(results).toHaveLength(1);
  });

  it("a malformed cancel_embed is ignored like any other malformed message", async () => {
    const db = makeDb();
    const setup: EmbeddingWorkerSetup = async () => ({
      db,
      pipeline: makePipeline({ embedTexts: async () => [new Float32Array([1])] }),
    });
    const { core, posts } = await initReadyCore(setup);

    core.handleMessage({ type: "cancel_embed" });
    core.handleMessage({ type: "cancel_embed", id: 42 });
    core.handleMessage({ type: "embed_texts", id: "req-ok", texts: ["a"] });
    await core.idle();

    expect(postsOfType(posts, "embed_texts_result")).toHaveLength(1);
  });

  it("remembered cancellations are bounded at 256 and evict OLDEST-first", async () => {
    // A cancel whose request never arrives lingers; the set must not grow without bound. 257
    // cancels push the first one out, so a request reusing that id is answered again, while an id
    // still remembered is suppressed — proving the eviction order, not only that one happened.
    const db = makeDb();
    const embedded: string[][] = [];
    const setup: EmbeddingWorkerSetup = async () => ({
      db,
      pipeline: makePipeline({
        embedTexts: async (texts) => {
          embedded.push(texts);
          return [new Float32Array([7])];
        },
      }),
    });
    const { core, posts } = await initReadyCore(setup);

    for (let i = 0; i <= 256; i += 1) core.handleMessage({ type: "cancel_embed", id: `c${i}` });
    core.handleMessage({ type: "embed_texts", id: "c0", texts: ["evicted"] });
    core.handleMessage({ type: "embed_texts", id: "c1", texts: ["still-cancelled"] });
    core.handleMessage({ type: "embed_texts", id: "c256", texts: ["newest"] });
    await core.idle();

    expect(embedded).toEqual([["evicted"]]);
    expect(postsOfType(posts, "embed_texts_result")).toEqual([
      { type: "embed_texts_result", id: "c0", ok: true, vectors: [[7]] },
    ]);
  });

  it("cancel_embed DURING an embed that then FAILS suppresses the error reply too", async () => {
    const db = makeDb();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let embedCalls = 0;
    const setup: EmbeddingWorkerSetup = async () => ({
      db,
      pipeline: makePipeline({
        embedTexts: async () => {
          embedCalls += 1;
          await gate;
          throw new Error("late failure");
        },
      }),
    });
    const { core, posts } = await initReadyCore(setup);

    core.handleMessage({ type: "embed_texts", id: "req-fail", texts: ["a"] });
    core.handleMessage({ type: "cancel_embed", id: "req-fail" });
    release?.();
    await core.idle();

    expect(embedCalls).toBe(1);
    expect(postsOfType(posts, "embed_texts_result")).toEqual([]);
    // The cancel was CONSUMED by the failed request, so the same id is answered next time.
    core.handleMessage({ type: "embed_texts", id: "req-fail", texts: ["b"] });
    await core.idle();
    expect(postsOfType(posts, "embed_texts_result")).toEqual([
      { type: "embed_texts_result", id: "req-fail", ok: false, error: "late failure" },
    ]);
  });
});
