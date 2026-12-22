import { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EmbeddingWorkerCore,
  type EmbeddingWorkerPipeline,
  type EmbeddingWorkerSetup,
  type InitMsg,
} from "../embedding-worker-core.ts";
import type { IndexedItem } from "../types.ts";

export const INIT_MSG: InitMsg = {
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

export function makePipeline(opts: FakePipelineOptions = {}): EmbeddingWorkerPipeline {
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
export async function initReadyCore(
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

export function postsOfType(posts: unknown[], type: string): Array<Record<string, unknown>> {
  return posts.filter(
    (p): p is Record<string, unknown> =>
      typeof p === "object" && p !== null && (p as { type?: unknown }).type === type,
  );
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupEmbeddingWorkerCoreTests() {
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

  return { makeDb };
}
