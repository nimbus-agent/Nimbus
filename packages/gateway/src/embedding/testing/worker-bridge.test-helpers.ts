import { beforeEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import type { EmbeddingRuntime } from "../embedding-runtime.ts";
import { tryCreateEmbeddingWorkerBridge } from "../worker-bridge.ts";

// Real, unique temp root for the fake model/data dir (S5443). The worker is faked —
// nothing is written under this path.
export const DATA_DIR = mkdtempSync(join(tmpdir(), "nimbus-worker-bridge-test-"));

export interface PostedMessage {
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface FakeWorkerHandle {
  fire: (data: unknown, origin?: string) => void;
  fireError: (init: { message: string; filename?: string; lineno?: number }) => void;
  posted: () => readonly PostedMessage[];
  terminated: () => boolean;
}

export const originalWorker = (globalThis as unknown as { Worker?: unknown }).Worker;

export function makeBridge(): EmbeddingRuntime {
  const logger = pino({ level: "silent" });
  const bridge = tryCreateEmbeddingWorkerBridge(
    ":memory:",
    DATA_DIR,
    { chunkTokens: 256, chunkOverlapTokens: 32, backfillBatchSize: 8, pauseOnBattery: false },
    logger,
  );
  if (bridge === null) {
    throw new Error("expected non-null bridge");
  }
  return bridge;
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupWorkerBridgeTests() {
  const handles: FakeWorkerHandle[] = [];

  function installFakeWorker(opts: { throwOnConstruct?: boolean } = {}): void {
    class FakeWorker {
      public onmessage: ((ev: MessageEvent) => void) | null = null;
      public onerror: ((ev: ErrorEvent) => void) | null = null;
      private readonly _posted: PostedMessage[] = [];
      private _terminated = false;
      constructor(_url: string) {
        if (opts.throwOnConstruct === true) {
          throw new Error("worker construction failed");
        }
        const handle: FakeWorkerHandle = {
          fire: (data: unknown, origin?: string): void => {
            if (this.onmessage === null) {
              return;
            }
            this.onmessage({
              data,
              origin: origin ?? "",
            } as MessageEvent);
          },
          fireError: (init): void => {
            this.onerror?.({
              message: init.message,
              filename: init.filename ?? "",
              lineno: init.lineno ?? 0,
            } as ErrorEvent);
          },
          posted: (): readonly PostedMessage[] => this._posted,
          terminated: (): boolean => this._terminated,
        };
        handles.push(handle);
      }
      public postMessage(msg: unknown): void {
        this._posted.push(msg as PostedMessage);
      }
      public terminate(): void {
        this._terminated = true;
      }
    }
    (globalThis as unknown as { Worker: unknown }).Worker = FakeWorker as unknown as typeof Worker;
  }

  beforeEach(() => {
    handles.length = 0;
  });

  function currentHandle(): FakeWorkerHandle {
    const h = handles.at(-1);
    if (h === undefined) {
      throw new Error("expected at least one fake worker handle");
    }
    return h;
  }

  return { installFakeWorker, currentHandle };
}
