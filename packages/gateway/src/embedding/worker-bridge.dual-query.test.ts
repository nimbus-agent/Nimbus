import { afterEach, describe, expect, test } from "bun:test";
import pino from "pino";
import {
  DATA_DIR,
  makeBridge,
  originalWorker,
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
  test("handleMessage tolerates non-object payloads, arrays, and unknown types", () => {
    installFakeWorker();
    const bridge = makeBridge();
    try {
      const handle = currentHandle();
      handle.fire(null);
      handle.fire("not-an-object");
      handle.fire([1, 2, 3]);
      handle.fire({ type: "no_such_type" });
      handle.fire({});
      handle.fire({ type: "init_error", message: 123 });
      expect(bridge.getBackfillProgress()).toBeNull();
      handle.fire({ type: "backfill_progress", done: "x", total: "y" });
      expect(bridge.getBackfillProgress()).toBeNull();
      handle.fire({ type: "backfill_progress", done: 3, total: 10 });
      expect(bridge.getBackfillProgress()).toEqual({ done: 3, total: 10 });
      // A pass is RUNNING between its first progress and its done — that window, and only that
      // window, is what a search discloses as "results may be incomplete".
      expect(bridge.getActiveBackfillPass()).toEqual({ done: 3, total: 10 });
      handle.fire({ type: "backfill_done", success: true });
      expect(bridge.getActiveBackfillPass()).toBeNull();
      // `nimbus status` still shows the last progress after the pass ends.
      expect(bridge.getBackfillProgress()).toEqual({ done: 3, total: 10 });
      handle.fire({ type: "backfill_done", success: true });
      handle.fire({ type: "backfill_done", success: false });
      handle.fire({ type: "embed_texts_result", id: 42 });
      handle.fire({
        type: "embed_texts_result",
        id: "no-such-id",
        ok: true,
        vectors: [[1, 2]],
      });
    } finally {
      bridge.terminate();
    }
  });

  test("rejects messages from disallowed origins", async () => {
    installFakeWorker();
    const g = globalThis as typeof globalThis & { origin?: unknown };
    const originalOrigin = g.origin;
    Object.defineProperty(g, "origin", {
      value: "https://nimbus.test",
      configurable: true,
      writable: true,
    });
    const bridge = makeBridge();
    try {
      const handle = currentHandle();
      handle.fire({ type: "ready" }, "https://evil.example");
      // The cross-origin "ready" was dropped, so the bridge is STILL warming — and a warming
      // bridge signals that, it does not fake a null vector.
      await expect(bridge.embedQuery("ignored")).rejects.toThrow(/warming up/);
      handle.fire({ type: "ready" }, "https://nimbus.test");
      const pending = bridge.embedQuery("hi");
      const sent = handle.posted().find((m) => m["type"] === "embed_texts");
      const id = sent?.["id"] as string;
      handle.fire(
        { type: "embed_texts_result", id, ok: true, vectors: [[0.5]] },
        "https://nimbus.test",
      );
      const ok = await pending;
      expect(ok).not.toBeNull();
    } finally {
      bridge.terminate();
      if (originalOrigin === undefined) {
        Reflect.deleteProperty(g, "origin");
      } else {
        Object.defineProperty(g, "origin", {
          value: originalOrigin,
          configurable: true,
          writable: true,
        });
      }
    }
  });

  test("settleGate is idempotent: init_error after ready does not reject", async () => {
    installFakeWorker();
    const bridge = makeBridge();
    try {
      const handle = currentHandle();
      handle.fire({ type: "ready" });
      handle.fire({ type: "init_error", message: "late error" });
      const pending = bridge.embedQuery("ready check");
      const sent = handle.posted().find((m) => m["type"] === "embed_texts");
      expect(sent).toBeDefined();
      handle.fire({
        type: "embed_texts_result",
        id: sent?.["id"] as string,
        ok: true,
        vectors: [[1]],
      });
      await pending;
    } finally {
      bridge.terminate();
    }
  });

  test("init_error before ready settles gate to rejected", async () => {
    installFakeWorker();
    const bridge = makeBridge();
    try {
      const handle = currentHandle();
      handle.fire({ type: "init_error", message: "model download failed" });
      const result = await bridge.embedQuery("anything");
      expect(result).toBeNull();
    } finally {
      bridge.terminate();
    }
  });

  test("getEmbeddingModel + getEmbeddingDims return static values", () => {
    installFakeWorker();
    const bridge = makeBridge();
    try {
      expect(typeof bridge.getEmbeddingModel()).toBe("string");
      expect(bridge.getEmbeddingDims()).toBe(384);
      expect(bridge.startBackgroundJobs()).toBeUndefined();
    } finally {
      bridge.terminate();
    }
  });

  test("embedQueryDual THROWS the warming condition (never the all-null shape) before ready", async () => {
    installFakeWorker();
    const bridge = makeBridge();
    try {
      await expect(bridge.embedQueryDual("hi")).rejects.toThrow(/warming up/);
    } finally {
      bridge.terminate();
    }
  });

  test("embedQueryDual returns the all-null shape once the worker is UNAVAILABLE", async () => {
    installFakeWorker();
    const bridge = makeBridge();
    try {
      currentHandle().fire({ type: "init_error", message: "no model" });
      const result = await bridge.embedQueryDual("hi");
      expect(result.vec384).toBeNull();
      expect(result.vec1536).toBeNull();
      expect(result.model384).toBeNull();
      expect(result.model1536).toBeNull();
    } finally {
      bridge.terminate();
    }
  });

  test("embedQueryDual populates vec384 + model384 only after ready", async () => {
    installFakeWorker();
    const bridge = makeBridge();
    try {
      const handle = currentHandle();
      handle.fire({ type: "ready" });
      const pending = bridge.embedQueryDual("hello");
      const sent = handle.posted().find((m) => m["type"] === "embed_texts");
      handle.fire({
        type: "embed_texts_result",
        id: sent?.["id"] as string,
        ok: true,
        vectors: [[0.7, 0.8]],
      });
      const result = await pending;
      expect(result.vec384).not.toBeNull();
      expect(result.vec1536).toBeNull();
      expect(typeof result.model384).toBe("string");
      expect(result.model1536).toBeNull();
    } finally {
      bridge.terminate();
    }
  });

  test("terminate clears pending callbacks and tolerates worker.terminate() throwing", async () => {
    installFakeWorker();
    const bridge = makeBridge();
    const handle = currentHandle();
    handle.fire({ type: "ready" });
    const pending = bridge.embedQuery("never-responds");
    await Promise.resolve();
    bridge.terminate();
    const result = await pending;
    expect(result).toBeNull();
    expect(handle.terminated()).toBe(true);
  });

  test("returns a bridge synchronously without blocking on worker init (real Worker)", () => {
    const logger = pino({ level: "silent" });
    const start = Date.now();
    const bridge = tryCreateEmbeddingWorkerBridge(
      ":memory:",
      DATA_DIR,
      { chunkTokens: 256, chunkOverlapTokens: 32, backfillBatchSize: 8, pauseOnBattery: false },
      logger,
    );
    const elapsedMs = Date.now() - start;
    expect(elapsedMs).toBeLessThan(1000);
    expect(bridge).not.toBeNull();
    if (bridge !== null) {
      expect(bridge.scheduleItemEmbedding("any-id")).toBeUndefined();
      // Warming, so this rejects rather than resolving null; swallow it here — the point of
      // THIS test is that construction did not block on the model.
      const queryResult = bridge.embedQuery("hello").catch(() => null);
      expect(queryResult).toBeInstanceOf(Promise);
      expect(bridge.getReadiness().state).toBe("warming");
      bridge.terminate();
    }
  });
});
