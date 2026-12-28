import { afterEach, describe, expect, test } from "bun:test";
import pino from "pino";

import {
  type EmbeddingTimeoutError,
  type EmbeddingWarmingError,
  isEmbeddingTimeoutError,
  isEmbeddingWarmingError,
} from "./embedding-readiness.ts";
import {
  DATA_DIR,
  makeBridge,
  originalWorker,
  type PostedMessage,
  setupWorkerBridgeTests,
} from "./testing/worker-bridge.test-helpers.ts";
import { tryCreateEmbeddingWorkerBridge } from "./worker-bridge.ts";

const { installFakeWorker, currentHandle } = setupWorkerBridgeTests();

afterEach(() => {
  if (originalWorker === undefined) {
    Reflect.deleteProperty(globalThis, "Worker");
  } else {
    (globalThis as unknown as { Worker: unknown }).Worker = originalWorker;
  }
});

describe("tryCreateEmbeddingWorkerBridge", () => {
  test("returns null when the Worker constructor throws (degraded path)", () => {
    installFakeWorker({ throwOnConstruct: true });
    const logger = pino({ level: "silent" });
    const bridge = tryCreateEmbeddingWorkerBridge(
      ":memory:",
      DATA_DIR,
      { chunkTokens: 256, chunkOverlapTokens: 32, backfillBatchSize: 8, pauseOnBattery: false },
      logger,
    );
    expect(bridge).toBeNull();
  });

  test("a worker error flips readiness from 'warming' to 'unavailable' with the reason", () => {
    // Without an onerror handler a dying Bun worker is COMPLETELY silent — the parent neither
    // crashes nor logs — so readiness would sit at 'warming' for the full 600 s init window and
    // read as "still downloading the model" rather than "dead".
    installFakeWorker();
    const bridge = makeBridge();
    try {
      expect(bridge.getReadiness().state).toBe("warming");
      currentHandle().fireError({ message: "onnxruntime failed to load" });
      const r = bridge.getReadiness();
      expect(r.state).toBe("unavailable");
      expect(r.reason).toBe("onnxruntime failed to load");
    } finally {
      bridge.terminate();
    }
  });

  test("a worker error settles the init gate instead of leaving it pending forever", async () => {
    installFakeWorker();
    const bridge = makeBridge();
    try {
      currentHandle().fireError({ message: "worker died" });
      // embedQuery must stop throwing EmbeddingWarmingError once the worker is known dead.
      await expect(bridge.embedQuery("hello")).resolves.toBeNull();
    } finally {
      bridge.terminate();
    }
  });

  test("an empty worker error message still yields a usable reason", () => {
    installFakeWorker();
    const bridge = makeBridge();
    try {
      currentHandle().fireError({ message: "" });
      expect(bridge.getReadiness().reason).toBe("embedding worker errored");
    } finally {
      bridge.terminate();
    }
  });

  test("a worker error AFTER ready does not un-ready a working runtime", () => {
    installFakeWorker();
    const bridge = makeBridge();
    try {
      currentHandle().fire({ type: "ready" });
      expect(bridge.getReadiness().state).toBe("ready");
      currentHandle().fireError({ message: "late blip" });
      expect(bridge.getReadiness().state).toBe("ready");
    } finally {
      bridge.terminate();
    }
  });

  test("posts init message synchronously to the worker", () => {
    installFakeWorker();
    const bridge = makeBridge();
    try {
      const posted = currentHandle().posted();
      expect(posted).toHaveLength(1);
      expect(posted[0]?.["type"]).toBe("init");
      expect(posted[0]?.["dbPath"]).toBe(":memory:");
    } finally {
      bridge.terminate();
    }
  });

  test("flips workerReady on ready message; embed query resolves to vector", async () => {
    installFakeWorker();
    const bridge = makeBridge();
    try {
      const handle = currentHandle();
      handle.fire({ type: "ready" });
      await Promise.resolve();

      const pending = bridge.embedQuery("hello world");
      const sent = handle
        .posted()
        .find((m): m is PostedMessage & { id: string } => m["type"] === "embed_texts");
      expect(sent).toBeDefined();
      const id = sent?.["id"];
      expect(typeof id).toBe("string");
      handle.fire({
        type: "embed_texts_result",
        id,
        ok: true,
        vectors: [[0.1, 0.2, 0.3]],
      });
      const result = await pending;
      expect(result).not.toBeNull();
      expect(result).toHaveLength(3);
      expect(result?.[0]).toBeCloseTo(0.1, 5);
    } finally {
      bridge.terminate();
    }
  });

  test("embed query resolves to null when worker reports ok:false", async () => {
    installFakeWorker();
    const bridge = makeBridge();
    try {
      const handle = currentHandle();
      handle.fire({ type: "ready" });
      await Promise.resolve();

      const pending = bridge.embedQuery("nope");
      const sent = handle.posted().find((m) => m["type"] === "embed_texts");
      const id = sent?.["id"] as string | undefined;
      handle.fire({
        type: "embed_texts_result",
        id,
        ok: false,
        error: "model not loaded",
      });
      const result = await pending;
      expect(result).toBeNull();
    } finally {
      bridge.terminate();
    }
  });

  // The #928 rule applied to the OTHER arm. A worker that never answers (starved, wedged) used to
  // resolve `null` after 60 s — indistinguishable from the permanent `unavailable` state, so hybrid
  // search silently became BM25 and an empty result read as "found nothing". This drives the REAL
  // timer: no reply is ever fired, and the only thing that can settle the call is the timeout arm.
  test("a ready worker that never answers REJECTS with the typed timeout — never a null vector", async () => {
    installFakeWorker();
    const KEY = "NIMBUS_EMBEDDING_QUERY_TIMEOUT_MS";
    const saved = process.env[KEY];
    process.env[KEY] = "40";
    const bridge = makeBridge();
    try {
      const handle = currentHandle();
      handle.fire({ type: "ready" });
      const started = Date.now();
      const outcome: unknown = await bridge.embedQuery("starved").then(
        (v) => ({ resolved: v }),
        (e: unknown) => ({ rejected: e }),
      );
      expect(outcome).not.toHaveProperty("resolved");
      const err = (outcome as { rejected: unknown }).rejected;
      expect(isEmbeddingTimeoutError(err)).toBe(true);
      expect((err as EmbeddingTimeoutError).timeoutMs).toBe(40);
      expect((err as EmbeddingTimeoutError).readiness.state).toBe("ready");
      // Bounded by the configured budget, not the old hard-coded 60 s.
      expect(Date.now() - started).toBeLessThan(10_000);

      // A late answer for the abandoned request must be ignored, not resolve a stale promise.
      const sent = handle.posted().find((m) => m["type"] === "embed_texts");
      handle.fire({ type: "embed_texts_result", id: sent?.["id"], ok: true, vectors: [[1]] });

      // Dropping the pending entry only stops the bridge listening; without a cancel the worker
      // still embeds the abandoned text and posts a reply, delaying whatever is queued behind it.
      const cancels = handle.posted().filter((m) => m["type"] === "cancel_embed");
      expect(cancels).toHaveLength(1);
      expect(cancels[0]?.["id"]).toBe(sent?.["id"]);

      // The dual path carries the same contract.
      const dual: unknown = await bridge.embedQueryDual("starved again").then(
        () => "resolved",
        (e: unknown) => e,
      );
      expect(isEmbeddingTimeoutError(dual)).toBe(true);
    } finally {
      bridge.terminate();
      if (saved === undefined) {
        Reflect.deleteProperty(process.env, KEY);
      } else {
        process.env[KEY] = saved;
      }
    }
  });

  // #928 false-green guard. This test previously asserted `null` — which is exactly the bug:
  // hybrid search with a null query vector silently degrades to BM25, and a query with no
  // lexical overlap then returns `[]`, indistinguishable from a legitimate "nothing matched".
  test("embedQuery THROWS the warming condition (never a null vector) before ready", async () => {
    installFakeWorker();
    const bridge = makeBridge();
    try {
      const handle = currentHandle();
      const before = handle.posted().length;
      let resolved: unknown = "not-called";
      let thrown: unknown;
      try {
        resolved = await bridge.embedQuery("warmup");
      } catch (err) {
        thrown = err;
      }
      expect(resolved).toBe("not-called");
      expect(isEmbeddingWarmingError(thrown)).toBe(true);
      expect((thrown as EmbeddingWarmingError).readiness.state).toBe("warming");
      const after = handle
        .posted()
        .slice(before)
        .filter((m) => m["type"] === "embed_texts");
      expect(after).toHaveLength(0);
    } finally {
      bridge.terminate();
    }
  });

  test("getReadiness walks warming -> ready, and warming -> unavailable on init_error", async () => {
    installFakeWorker();
    const bridge = makeBridge();
    try {
      const handle = currentHandle();
      expect(bridge.getReadiness().state).toBe("warming");
      handle.fire({ type: "model_progress", file: "model.onnx", loadedBytes: 5, totalBytes: 20 });
      const warming = bridge.getReadiness();
      expect(warming.state).toBe("warming");
      expect(warming.download).toEqual({
        file: "model.onnx",
        loadedBytes: 5,
        totalBytes: 20,
        percent: 25,
      });
      handle.fire({ type: "ready" });
      const ready = bridge.getReadiness();
      expect(ready.state).toBe("ready");
      expect(ready.download).toBeNull();
      expect(ready.model).toBe("all-MiniLM-L6-v2");
      expect(ready.dims).toBe(384);
    } finally {
      bridge.terminate();
    }

    installFakeWorker();
    const failing = makeBridge();
    try {
      currentHandle().fire({ type: "init_error", message: "ENOTFOUND huggingface.co" });
      const r = failing.getReadiness();
      expect(r.state).toBe("unavailable");
      expect(r.reason).toContain("ENOTFOUND");
      // `unavailable` is permanent for this process, so `null` is the honest answer here.
      expect(await failing.embedQuery("q")).toBeNull();
    } finally {
      failing.terminate();
    }
  });

  test("malformed model_progress messages are ignored", () => {
    installFakeWorker();
    const bridge = makeBridge();
    try {
      const handle = currentHandle();
      handle.fire({ type: "model_progress" });
      handle.fire({ type: "model_progress", file: 1, loadedBytes: 1, totalBytes: 2 });
      expect(bridge.getReadiness().download).toBeNull();
      handle.fire({
        type: "model_progress",
        file: "f",
        loadedBytes: 1,
        totalBytes: 0,
        percent: 42,
      });
      expect(bridge.getReadiness().download?.percent).toBe(42);
    } finally {
      bridge.terminate();
    }
  });

  test("scheduleItemEmbedding is a no-op before ready, posts after ready", () => {
    installFakeWorker();
    const bridge = makeBridge();
    try {
      const handle = currentHandle();
      bridge.scheduleItemEmbedding("item-pre");
      const preCount = handle.posted().filter((m) => m["type"] === "embed_item").length;
      expect(preCount).toBe(0);

      handle.fire({ type: "ready" });
      bridge.scheduleItemEmbedding("item-post-1");
      bridge.scheduleItemEmbedding("item-post-2");
      const embedItems = handle
        .posted()
        .filter((m): m is PostedMessage & { itemId: string } => m["type"] === "embed_item");
      expect(embedItems).toHaveLength(2);
      expect(embedItems[0]?.["itemId"]).toBe("item-post-1");
      expect(embedItems[1]?.["itemId"]).toBe("item-post-2");
    } finally {
      bridge.terminate();
    }
  });
});
