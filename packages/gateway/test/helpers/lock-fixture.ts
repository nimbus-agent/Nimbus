/** Drives `lock-worker.ts`: a file database in a fresh folder and the second connection to it. */
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyWritablePragmas } from "../../src/db/writable-pragmas.ts";
import type { LockWorkerReply, LockWorkerRequest } from "./lock-worker.ts";
import { rmDirWithRetry } from "./rm-dir-with-retry.ts";

/** How long `close` waits for a worker that no longer answers. */
const CLOSE_ANSWER_MS = 5_000;

type Done = Extract<LockWorkerReply, { event: "done" }>;

export interface LockFixture {
  readonly db: Database;
  readonly path: string;
  /** Sends a request; resolves at the worker's first answer, `done` when the work is over. */
  start(request: LockWorkerRequest): Promise<{ done: Promise<Done> }>;
  /** Commits from the worker without pause until the returned function is called. */
  keepWriting(): Promise<() => Promise<Done>>;
  close(): Promise<void>;
}

export async function openLockFixture(prepare?: (db: Database) => void): Promise<LockFixture> {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-lock-"));
  const path = join(dir, "index.db");
  const db = new Database(path);
  applyWritablePragmas(db);
  prepare?.(db);
  const worker = new Worker(new URL("./lock-worker.ts", import.meta.url).href);
  const next = (done: boolean): Promise<LockWorkerReply> =>
    new Promise((resolve, reject) => {
      const onMessage = (event: MessageEvent<LockWorkerReply>): void => {
        if ((event.data.event === "done") !== done) return;
        worker.removeEventListener("message", onMessage);
        resolve(event.data);
      };
      worker.addEventListener("message", onMessage);
      worker.addEventListener("error", (event) => reject(new Error(event.message)), { once: true });
    });
  const start: LockFixture["start"] = async (request) => {
    const first = next(false);
    const done = next(true) as Promise<Done>;
    done.catch(() => {});
    worker.postMessage(request);
    await first;
    return { done };
  };
  await start({ op: "open", path });
  return {
    db,
    path,
    start,
    async keepWriting() {
      const stop = new SharedArrayBuffer(4);
      const { done } = await start({ op: "keepWriting", stop });
      return () => {
        Atomics.store(new Int32Array(stop), 0, 1);
        return done;
      };
    },
    async close() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const gaveUp = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CLOSE_ANSWER_MS);
      });
      try {
        await Promise.race([start({ op: "close" }), gaveUp]);
      } finally {
        clearTimeout(timer);
        worker.terminate();
        db.close();
        rmDirWithRetry(dir);
      }
    },
  };
}
