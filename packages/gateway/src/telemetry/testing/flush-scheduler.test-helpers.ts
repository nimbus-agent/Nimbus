import { Database } from "bun:sqlite";
import { mock } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";

type TickFn = () => void;

export function installFakeTimers(): {
  capturedTick: () => TickFn | undefined;
  capturedIntervalMs: () => number | undefined;
  clearIntervalMock: ReturnType<typeof mock>;
  restore: () => void;
} {
  let capturedCb: TickFn | undefined;
  let capturedMs: number | undefined;

  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;

  const clearIntervalMock = mock((_handle: unknown) => {});

  // biome-ignore lint/suspicious/noExplicitAny: stubbing a global
  (globalThis as any).setInterval = (cb: TickFn, ms: number) => {
    capturedCb = cb;
    capturedMs = ms;
    return 999_999;
  };
  // biome-ignore lint/suspicious/noExplicitAny: stubbing a global
  (globalThis as any).clearInterval = clearIntervalMock;

  return {
    capturedTick: () => capturedCb,
    capturedIntervalMs: () => capturedMs,
    clearIntervalMock,
    restore: () => {
      // biome-ignore lint/suspicious/noExplicitAny: restoring a global
      (globalThis as any).setInterval = origSetInterval;
      // biome-ignore lint/suspicious/noExplicitAny: restoring a global
      (globalThis as any).clearInterval = origClearInterval;
    },
  };
}

export function installFetchSpy(opts: { ok: boolean; status?: number; throws?: string }): {
  callCount: () => number;
  lastBody: () => unknown;
  restore: () => void;
} {
  const origFetch = globalThis.fetch;
  let count = 0;
  let lastBody: unknown;

  // biome-ignore lint/suspicious/noExplicitAny: stubbing a global
  (globalThis as any).fetch = async (_url: string, init?: RequestInit) => {
    count += 1;
    if (init?.body !== undefined) {
      try {
        lastBody = JSON.parse(init.body as string);
      } catch {
        lastBody = init.body;
      }
    }
    if (opts.throws !== undefined) {
      throw new Error(opts.throws);
    }
    return { ok: opts.ok, status: opts.status ?? (opts.ok ? 200 : 500) };
  };

  return {
    callCount: () => count,
    lastBody: () => lastBody,
    restore: () => {
      // biome-ignore lint/suspicious/noExplicitAny: restoring a global
      (globalThis as any).fetch = origFetch;
    },
  };
}

export type Harness = {
  db: Database;
  dataDir: string;
  tomlPath: string;
  cleanup: () => void;
};

export function makeHarness(tomlContent?: string): Harness {
  const dataDir = mkdtempSync(join(tmpdir(), "nimbus-flush-sched-"));
  const tomlPath = join(dataDir, "nimbus.toml");
  const content =
    tomlContent ??
    `[telemetry]\nenabled = true\nflush_interval_seconds = 60\nendpoint = "https://example.com/ingest"\n`;
  writeFileSync(tomlPath, content, "utf8");
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE item (
      id TEXT PRIMARY KEY,
      service TEXT NOT NULL,
      body TEXT
    );
    CREATE TABLE embedding_chunk (
      id INTEGER PRIMARY KEY,
      item_id TEXT NOT NULL
    );
    CREATE TABLE sync_state (
      connector_id TEXT PRIMARY KEY,
      last_sync_at INTEGER
    );
  `);
  return {
    db,
    dataDir,
    tomlPath,
    cleanup: () => {
      try {
        db.close();
      } catch {
        /* ignore */
      }
      try {
        rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* Windows file-handle race */
      }
    },
  };
}

export const silentLogger = pino({ level: "silent" });

export function yieldMs(ms = 80): Promise<void> {
  return new Promise<void>((r) => setTimeout(r, ms));
}
