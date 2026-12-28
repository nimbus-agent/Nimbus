/**
 * The other connection of the lock tests: a worker with its own handle on the same file.
 * `hold` keeps the write lock for a while, `write` commits one transaction, and `keepWriting` commits
 * one after another until the shared flag is set, as the embedding worker does during a sync.
 * `close` releases the handle, so the folder can be removed.
 */
import { Database } from "bun:sqlite";
import { applyWritablePragmas } from "../../src/db/writable-pragmas.ts";
import { isAcceptableWorkerOrigin } from "../../src/platform/worker-security.ts";

declare const self: Worker;

export type LockWorkerRequest =
  | { readonly op: "open"; readonly path: string }
  | { readonly op: "hold"; readonly ms: number }
  | { readonly op: "write" }
  | { readonly op: "close" }
  | { readonly op: "keepWriting"; readonly stop: SharedArrayBuffer };

export type LockWorkerReply =
  | { readonly event: "opened" | "held" | "writing" | "started" | "closed" }
  | { readonly event: "done"; readonly writes: number; readonly waitedMs: number };

let db: Database | undefined;

const reply = (message: LockWorkerReply): void => self.postMessage(message);

self.onmessage = (event: MessageEvent<LockWorkerRequest>): void => {
  if (!isAcceptableWorkerOrigin(event)) return;
  const request = event.data;
  if (request.op === "open") {
    db = new Database(request.path);
    applyWritablePragmas(db);
    db.run("CREATE TABLE IF NOT EXISTS lock_probe (id INTEGER PRIMARY KEY, writer TEXT)");
    reply({ event: "opened" });
    return;
  }
  if (request.op === "close") {
    db?.close();
    db = undefined;
    reply({ event: "closed" });
    return;
  }
  if (db === undefined) throw new Error("open first");
  const handle = db;
  const write = handle.transaction(() => {
    handle.run("INSERT INTO lock_probe (writer) VALUES ('worker')");
  });
  const from = performance.now();
  let writes = 0;
  if (request.op === "hold") {
    handle
      .transaction(() => {
        handle.run("INSERT INTO lock_probe (writer) VALUES ('worker')");
        reply({ event: "held" });
        Bun.sleepSync(request.ms);
      })
      .immediate();
    writes = 1;
  } else if (request.op === "write") {
    reply({ event: "writing" });
    write.immediate();
    writes = 1;
  } else {
    const stop = new Int32Array(request.stop);
    reply({ event: "started" });
    while (Atomics.load(stop, 0) === 0) {
      write.immediate();
      writes += 1;
      Bun.sleepSync(1);
    }
  }
  reply({ event: "done", writes, waitedMs: performance.now() - from });
};
