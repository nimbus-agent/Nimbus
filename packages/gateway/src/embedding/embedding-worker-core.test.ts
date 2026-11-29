import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EmbeddingWorkerCore,
  type EmbeddingWorkerPipeline,
  type EmbeddingWorkerSetup,
  type InitMsg,
  type InMsg,
  isInMsg,
} from "./embedding-worker-core.ts";
import type { IndexedItem } from "./types.ts";

// Tracks every real bun:sqlite DB we open so afterEach can close it (no handle leak).
// NOTE: do NOT mark these tests it.concurrent — this shared tracker assumes Bun's
// default sequential execution.
const openDbs: Database[] = [];

afterEach(() => {
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    db?.close();
  }
});

function makeDb(): Database {
  const db = new Database(":memory:");
  db.run(
    `CREATE TABLE item (
       id TEXT PRIMARY KEY,
       service TEXT,
       type TEXT,
       title TEXT,
       body_preview TEXT
     )`,
  );
  openDbs.push(db);
  return db;
}

const INIT_MSG: InitMsg = {
  type: "init",
  dbPath: ":memory:",
  cacheDir: join(tmpdir(), "cache"),
  toml: { chunkTokens: 256, chunkOverlapTokens: 32, backfillBatchSize: 50 },
};

type FakePipelineOptions = {
  embedTexts?: (texts: string[]) => Promise<Float32Array[]>;
  embedItem?: (item: IndexedItem) => Promise<void>;
  backfillAll?: (onProgress?: (done: number, total: number) => void) => Promise<void>;
};

function makePipeline(opts: FakePipelineOptions = {}): EmbeddingWorkerPipeline {
  return {
    embedTexts: opts.embedTexts ?? (async () => []),
    embedItem: opts.embedItem ?? (async () => {}),
    backfillAll: opts.backfillAll ?? (async () => {}),
  };
}

/**
 * Build a core and drive it to readiness deterministically: send `init`, then resolve
 * once the `backfill_done` post is observed (init's detached backfill has completed).
 */
async function initReadyCore(
  setup: EmbeddingWorkerSetup,
): Promise<{ core: EmbeddingWorkerCore; posts: unknown[] }> {
  const posts: unknown[] = [];
  let onBackfillDone: (() => void) | null = null;
  const backfillDone = new Promise<void>((resolve) => {
    onBackfillDone = resolve;
  });
  const core = new EmbeddingWorkerCore({
    sendToMain: (data: unknown) => {
      posts.push(data);
      if (
        typeof data === "object" &&
        data !== null &&
        (data as { type?: unknown }).type === "backfill_done"
      ) {
        onBackfillDone?.();
      }
    },
    setup,
  });
  core.handleMessage(INIT_MSG);
  await backfillDone;
  await core.idle();
  return { core, posts };
}

function postsOfType(posts: unknown[], type: string): Array<Record<string, unknown>> {
  return posts.filter(
    (p): p is Record<string, unknown> =>
      typeof p === "object" && p !== null && (p as { type?: unknown }).type === type,
  );
}

describe("EmbeddingWorkerCore", () => {
  it("init success posts ready, backfill_progress, and backfill_done(success:true)", async () => {
    const db = makeDb();
    const setup: EmbeddingWorkerSetup = async () => ({
      db,
      pipeline: makePipeline({
        backfillAll: async (onProgress) => {
          onProgress?.(1, 2);
          onProgress?.(2, 2);
        },
      }),
    });
    const { posts } = await initReadyCore(setup);

    expect(postsOfType(posts, "ready")).toHaveLength(1);
    const progress = postsOfType(posts, "backfill_progress");
    expect(progress).toHaveLength(2);
    expect(progress[0]).toEqual({ type: "backfill_progress", done: 1, total: 2 });
    expect(progress[1]).toEqual({ type: "backfill_progress", done: 2, total: 2 });
    expect(postsOfType(posts, "backfill_done")).toEqual([{ type: "backfill_done", success: true }]);
  });

  it("init where backfillAll throws posts ready then backfill_done(success:false)", async () => {
    const db = makeDb();
    const setup: EmbeddingWorkerSetup = async () => ({
      db,
      pipeline: makePipeline({
        backfillAll: async () => {
          throw new Error("backfill boom");
        },
      }),
    });
    const { posts } = await initReadyCore(setup);

    expect(postsOfType(posts, "ready")).toHaveLength(1);
    expect(postsOfType(posts, "backfill_done")).toEqual([
      { type: "backfill_done", success: false, error: "backfill boom" },
    ]);
  });

  it("init where setup throws posts init_error and stays not-ready", async () => {
    const posts: unknown[] = [];
    const setup: EmbeddingWorkerSetup = async () => {
      throw new Error("setup boom");
    };
    const core = new EmbeddingWorkerCore({
      sendToMain: (data) => posts.push(data),
      setup,
    });
    core.handleMessage(INIT_MSG);
    await core.idle();

    expect(postsOfType(posts, "init_error")).toEqual([
      { type: "init_error", message: "setup boom" },
    ]);
    expect(postsOfType(posts, "ready")).toHaveLength(0);

    // A subsequent embed_texts produces NO result (core stayed not-ready).
    core.handleMessage({ type: "embed_texts", id: "x", texts: ["hello"] });
    await core.idle();
    expect(postsOfType(posts, "embed_texts_result")).toHaveLength(0);
  });

  it("ignores embed_texts / embed_item before init (not-ready guard)", async () => {
    const posts: unknown[] = [];
    const setup: EmbeddingWorkerSetup = async () => ({
      db: makeDb(),
      pipeline: makePipeline(),
    });
    const core = new EmbeddingWorkerCore({
      sendToMain: (data) => posts.push(data),
      setup,
    });
    core.handleMessage({ type: "embed_texts", id: "a", texts: ["x"] });
    core.handleMessage({ type: "embed_item", itemId: "i1" });
    await core.idle();
    expect(posts).toHaveLength(0);
  });

  it("ignores an unknown/malformed message type on a ready core (no throw, no new post)", async () => {
    const db = makeDb();
    const setup: EmbeddingWorkerSetup = async () => ({ db, pipeline: makePipeline() });
    const { core, posts } = await initReadyCore(setup);
    const before = posts.length;

    expect(() => core.handleMessage({ type: "nope" } as unknown as InMsg)).not.toThrow();
    await core.idle();
    expect(posts).toHaveLength(before);
  });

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

  it("embed_texts ok posts embed_texts_result with plain number-array vectors", async () => {
    const db = makeDb();
    const setup: EmbeddingWorkerSetup = async () => ({
      db,
      pipeline: makePipeline({
        embedTexts: async () => [new Float32Array([1, 2, 3]), new Float32Array([4, 5])],
      }),
    });
    const { core, posts } = await initReadyCore(setup);

    core.handleMessage({ type: "embed_texts", id: "req-1", texts: ["a", "b"] });
    await core.idle();

    const results = postsOfType(posts, "embed_texts_result");
    expect(results).toHaveLength(1);
    const r = results[0] as {
      type: string;
      id: string;
      ok: boolean;
      vectors: number[][];
    };
    expect(r.id).toBe("req-1");
    expect(r.ok).toBe(true);
    expect(Array.isArray(r.vectors)).toBe(true);
    expect(Array.isArray(r.vectors[0])).toBe(true);
    expect(r.vectors).toEqual([
      [1, 2, 3],
      [4, 5],
    ]);
  });

  it("embed_texts error posts embed_texts_result ok:false with the error message", async () => {
    const db = makeDb();
    const setup: EmbeddingWorkerSetup = async () => ({
      db,
      pipeline: makePipeline({
        embedTexts: async () => {
          throw new Error("embed boom");
        },
      }),
    });
    const { core, posts } = await initReadyCore(setup);

    core.handleMessage({ type: "embed_texts", id: "req-err", texts: ["a"] });
    await core.idle();

    expect(postsOfType(posts, "embed_texts_result")).toEqual([
      { type: "embed_texts_result", id: "req-err", ok: false, error: "embed boom" },
    ]);
  });

  it("embed_item embeds a found row and skips a missing row (no throw)", async () => {
    const db = makeDb();
    db.run("INSERT INTO item (id, service, type, title, body_preview) VALUES (?, ?, ?, ?, ?)", [
      "i1",
      "github",
      "issue",
      "Title",
      "Body",
    ]);
    const embedded: IndexedItem[] = [];
    const setup: EmbeddingWorkerSetup = async () => ({
      db,
      pipeline: makePipeline({
        embedItem: async (item) => {
          embedded.push(item);
        },
      }),
    });
    const { core } = await initReadyCore(setup);

    core.handleMessage({ type: "embed_item", itemId: "i1" });
    core.handleMessage({ type: "embed_item", itemId: "missing" });
    await core.idle();

    expect(embedded).toHaveLength(1);
    expect(embedded[0]).toEqual({
      id: "i1",
      service: "github",
      type: "issue",
      title: "Title",
      body_preview: "Body",
    });
  });

  it("embed_item skips a cost_allocation row (FinOps exclusion) and still embeds its neighbour", async () => {
    const db = makeDb();
    for (const [id, type] of [
      ["c1", "cost_allocation"],
      ["d1", "doc"],
    ] as const) {
      db.run("INSERT INTO item (id, service, type, title, body_preview) VALUES (?, ?, ?, ?, ?)", [
        id,
        "vantage",
        type,
        "T",
        "B",
      ]);
    }
    const embedded: string[] = [];
    const setup: EmbeddingWorkerSetup = async () => ({
      db,
      pipeline: makePipeline({
        embedItem: async (item) => {
          embedded.push(item.id);
        },
      }),
    });
    const { core } = await initReadyCore(setup);
    core.handleMessage({ type: "embed_item", itemId: "c1" });
    core.handleMessage({ type: "embed_item", itemId: "d1" });
    await core.idle();
    expect(embedded).toEqual(["d1"]);
  });

  it("embed_item queue keeps draining after a failed task (queue not wedged, no unhandled rejection)", async () => {
    const db = makeDb();
    db.run("INSERT INTO item (id, service, type, title, body_preview) VALUES (?, ?, ?, ?, ?)", [
      "A",
      "s",
      "t",
      "TA",
      null,
    ]);
    db.run("INSERT INTO item (id, service, type, title, body_preview) VALUES (?, ?, ?, ?, ?)", [
      "B",
      "s",
      "t",
      "TB",
      null,
    ]);
    let firstCall = true;
    const embedded: string[] = [];
    const setup: EmbeddingWorkerSetup = async () => ({
      db,
      pipeline: makePipeline({
        embedItem: async (item) => {
          if (firstCall) {
            firstCall = false;
            throw new Error("first task boom");
          }
          embedded.push(item.id);
        },
      }),
    });
    const { core } = await initReadyCore(setup);

    let unhandled = false;
    const onUnhandled = () => {
      unhandled = true;
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      core.handleMessage({ type: "embed_item", itemId: "A" });
      core.handleMessage({ type: "embed_item", itemId: "B" });
      await core.idle();
      // give any pending microtasks a tick to surface an unhandled rejection
      await Bun.sleep(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    expect(embedded).toEqual(["B"]); // B's embedItem ran — queue drained past A's failure
    expect(unhandled).toBe(false);
  });

  it("ignores a duplicate init (no re-init, no overlapping backfill)", async () => {
    const db = makeDb();
    let setupCalls = 0;
    const posts: unknown[] = [];
    let onBackfillDone: (() => void) | null = null;
    const backfillDone = new Promise<void>((resolve) => {
      onBackfillDone = resolve;
    });
    const core = new EmbeddingWorkerCore({
      sendToMain: (data) => {
        posts.push(data);
        if (
          typeof data === "object" &&
          data !== null &&
          (data as { type?: unknown }).type === "backfill_done"
        ) {
          onBackfillDone?.();
        }
      },
      setup: async () => {
        setupCalls += 1;
        return { db, pipeline: makePipeline() };
      },
    });
    core.handleMessage(INIT_MSG);
    core.handleMessage(INIT_MSG); // duplicate — must be ignored (initStarted guard)
    await backfillDone;
    await core.idle();

    expect(setupCalls).toBe(1);
    expect(postsOfType(posts, "ready")).toHaveLength(1);
    expect(postsOfType(posts, "backfill_done")).toHaveLength(1);
  });

  it("handleMessage(null) on a ready core posts nothing and does not throw", async () => {
    const db = makeDb();
    const setup: EmbeddingWorkerSetup = async () => ({ db, pipeline: makePipeline() });
    const { core, posts } = await initReadyCore(setup);
    const before = posts.length;

    expect(() => core.handleMessage(null)).not.toThrow();
    await core.idle();
    expect(posts).toHaveLength(before);
  });

  it("handleMessage({type:'embed_item'}) missing itemId on a ready core posts nothing", async () => {
    const db = makeDb();
    const setup: EmbeddingWorkerSetup = async () => ({ db, pipeline: makePipeline() });
    const { core, posts } = await initReadyCore(setup);
    const before = posts.length;

    expect(() => core.handleMessage({ type: "embed_item" })).not.toThrow();
    await core.idle();
    expect(posts).toHaveLength(before);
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

  it("a non-Error thrown by setup is stringified into init_error", async () => {
    const posts: unknown[] = [];
    const core = new EmbeddingWorkerCore({
      sendToMain: (data) => posts.push(data),
      setup: async () => {
        throw "model cache missing";
      },
    });
    core.handleMessage(INIT_MSG);
    await core.idle();
    expect(posts).toEqual([{ type: "init_error", message: "model cache missing" }]);
  });

  it("a non-Error thrown by embedTexts is stringified into the error reply", async () => {
    const db = makeDb();
    const setup: EmbeddingWorkerSetup = async () => ({
      db,
      pipeline: makePipeline({
        embedTexts: async () => {
          throw 503;
        },
      }),
    });
    const { core, posts } = await initReadyCore(setup);
    core.handleMessage({ type: "embed_texts", id: "req-num", texts: ["a"] });
    await core.idle();
    expect(postsOfType(posts, "embed_texts_result")).toEqual([
      { type: "embed_texts_result", id: "req-num", ok: false, error: "503" },
    ]);
  });
});

describe("isInMsg init guard — each field is checked", () => {
  const valid = {
    type: "init",
    dbPath: ":memory:",
    cacheDir: join(tmpdir(), "cache"),
    toml: { chunkTokens: 256, chunkOverlapTokens: 32, backfillBatchSize: 50 },
  };

  it("accepts pauseOnBattery when it is a boolean", () => {
    expect(isInMsg({ ...valid, toml: { ...valid.toml, pauseOnBattery: false } })).toBe(true);
    expect(isInMsg({ ...valid, toml: { ...valid.toml, pauseOnBattery: true } })).toBe(true);
  });

  it("rejects a present-but-non-boolean pauseOnBattery instead of defaulting it", () => {
    expect(isInMsg({ ...valid, toml: { ...valid.toml, pauseOnBattery: "false" } })).toBe(false);
    expect(isInMsg({ ...valid, toml: { ...valid.toml, pauseOnBattery: 0 } })).toBe(false);
  });

  it("rejects a non-string cacheDir", () => {
    expect(isInMsg({ ...valid, cacheDir: 7 })).toBe(false);
  });

  it("rejects a missing toml object", () => {
    const { toml: _omit, ...noToml } = valid;
    expect(isInMsg(noToml)).toBe(false);
  });

  it("rejects non-numeric chunkTokens and chunkOverlapTokens", () => {
    expect(isInMsg({ ...valid, toml: { ...valid.toml, chunkTokens: "256" } })).toBe(false);
    expect(isInMsg({ ...valid, toml: { ...valid.toml, chunkOverlapTokens: null } })).toBe(false);
  });

  it("accepts a well-formed cancel_embed and rejects a non-string id", () => {
    expect(isInMsg({ type: "cancel_embed", id: "r1" })).toBe(true);
    expect(isInMsg({ type: "cancel_embed", id: 1 })).toBe(false);
  });
});

describe("isInMsg", () => {
  it("rejects non-object / null / primitive inputs", () => {
    expect(isInMsg(null)).toBe(false);
    expect(isInMsg(undefined)).toBe(false);
    expect(isInMsg(42)).toBe(false);
    expect(isInMsg("x")).toBe(false);
    expect(isInMsg({})).toBe(false);
  });

  it("rejects an object with an unknown type", () => {
    expect(isInMsg({ type: "nope" })).toBe(false);
  });

  it("accepts a valid init message and rejects a malformed one", () => {
    expect(
      isInMsg({
        type: "init",
        dbPath: ":memory:",
        cacheDir: join(tmpdir(), "cache"),
        toml: { chunkTokens: 256, chunkOverlapTokens: 32, backfillBatchSize: 50 },
      }),
    ).toBe(true);
    // missing dbPath
    expect(
      isInMsg({
        type: "init",
        cacheDir: join(tmpdir(), "cache"),
        toml: { chunkTokens: 256, chunkOverlapTokens: 32, backfillBatchSize: 50 },
      }),
    ).toBe(false);
    // toml missing a numeric field
    expect(
      isInMsg({
        type: "init",
        dbPath: ":memory:",
        cacheDir: join(tmpdir(), "cache"),
        toml: { chunkTokens: 256, chunkOverlapTokens: 32 },
      }),
    ).toBe(false);
  });

  it("accepts a valid embed_texts message and rejects a malformed one", () => {
    expect(isInMsg({ type: "embed_texts", id: "x", texts: ["a", "b"] })).toBe(true);
    // non-string element in texts
    expect(isInMsg({ type: "embed_texts", id: "x", texts: ["a", 1] })).toBe(false);
    // sparse array (holes) — Array.prototype.every would skip them; the guard must reject
    expect(isInMsg({ type: "embed_texts", id: "x", texts: Array(2) })).toBe(false);
    // texts not an array
    expect(isInMsg({ type: "embed_texts", id: "x", texts: "a" })).toBe(false);
    // missing id
    expect(isInMsg({ type: "embed_texts", texts: ["a"] })).toBe(false);
  });

  it("accepts a valid embed_item message and rejects one missing itemId", () => {
    expect(isInMsg({ type: "embed_item", itemId: "i1" })).toBe(true);
    expect(isInMsg({ type: "embed_item" })).toBe(false);
  });
});
