import { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import type { ServerWebSocket } from "bun";
import { runIndexedSchemaMigrations } from "../../../index/migrations/runner.ts";
import type { BrowserLane } from "../../cu-types.ts";
import { type BrowserLaneRuntime, openBrowserLane } from "../browser.ts";
import { buildChromiumLaunchPolicy } from "../browser-launch.ts";
import type { CdpSocket } from "../cdp-session.ts";

export const PROFILE = process.platform === "win32" ? "C:\\tmp\\cu-test" : "/tmp/cu-test";

export function makeDb(): Database {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 57);
  return db;
}

export function egressRows(db: Database): Array<{
  destination: string;
  method: string;
  payload_summary: string;
  result_status: string;
  source_type: string;
}> {
  return db
    .query<
      {
        destination: string;
        method: string;
        payload_summary: string;
        result_status: string;
        source_type: string;
      },
      []
    >(
      `SELECT destination, method, payload_summary, result_status, source_type
       FROM egress_ledger WHERE source_type = 'browser' ORDER BY id ASC`,
    )
    .all();
}

// ── A fake Chromium: a real WebSocket server speaking just enough CDP ────────────────────────────

export interface FakeBrowser {
  readonly url: string;
  /** Every command frame the driver sent, in order. */
  readonly received: Array<Record<string, unknown>>;
  /** Push a protocol EVENT at the driver (e.g. a paused request). */
  emit: (msg: Record<string, unknown>) => void;
  /** Override the result for one method. */
  respondWith: (method: string, result: Record<string, unknown>) => void;
  /** Make one method answer with a protocol error. */
  failWith: (method: string, message: string) => void;
  /** Drop the socket, as a crashing browser would. */
  drop: () => void;
  stop: () => void;
}

export function startFakeBrowser(): FakeBrowser {
  const received: Array<Record<string, unknown>> = [];
  const overrides = new Map<string, Record<string, unknown>>();
  const failures = new Map<string, string>();
  let live: ServerWebSocket<unknown> | null = null;

  const server = Bun.serve({
    port: 0,
    fetch: (req, s) => (s.upgrade(req) ? undefined : new Response("no", { status: 400 })),
    websocket: {
      open: (ws) => {
        live = ws;
      },
      message: (ws, raw) => {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        received.push(msg);
        const method = String(msg["method"]);
        const fail = failures.get(method);
        if (fail !== undefined) {
          ws.send(JSON.stringify({ id: msg["id"], error: { code: -32000, message: fail } }));
          return;
        }
        const base: Record<string, unknown> =
          method === "Target.createTarget"
            ? { targetId: "target-1" }
            : method === "Target.attachToTarget"
              ? { sessionId: "cdp-session-1" }
              : {};
        ws.send(JSON.stringify({ id: msg["id"], result: overrides.get(method) ?? base }));
      },
    },
  });

  return {
    url: `ws://127.0.0.1:${server.port}/devtools/browser/abc`,
    received,
    emit: (msg) => live?.send(JSON.stringify(msg)),
    respondWith: (method, result) => overrides.set(method, result),
    failWith: (method, message) => failures.set(method, message),
    drop: () => live?.close(),
    stop: () => server.stop(true),
  };
}

/** A fake Chromium PROCESS: emits the DevTools line on stderr, records kills. */
export function fakeChild(wsUrl: string | null): ChildProcess & { killed: () => boolean } {
  const child = new EventEmitter() as unknown as ChildProcess & { killed: () => boolean };
  const stderr = new EventEmitter();
  Object.assign(child, {
    stderr,
    kill: () => {
      killedFlag = true;
      // EMIT `exit`, because `close()` now AWAITS the process actually going away — a fake that
      // only records the signal would make every `close()` sit out the SIGTERM+SIGKILL grace
      // periods (7s each) and turn this suite into a timeout farm. Emitting also keeps the fake
      // honest about what it is standing in for: a real browser that has exited.
      queueMicrotask(() => child.emit("exit", 0));
      return true;
    },
    killed: () => killedFlag,
  });
  let killedFlag = false;
  if (wsUrl !== null) {
    // Split across two chunks on purpose: Chromium's banner arrives in pieces, and a scanner that
    // only tested each chunk in isolation would never match the line.
    queueMicrotask(() => {
      stderr.emit("data", Buffer.from("DevTools listen"));
      stderr.emit("data", Buffer.from(`ing on ${wsUrl}\n`));
    });
  }
  return child;
}

export function sentMethods(fake: FakeBrowser): string[] {
  return fake.received.map((m) => String(m["method"]));
}

/** The `params` of the FIRST frame recorded for `method`, asserting one was actually sent. */
export function paramsOf(fake: FakeBrowser, method: string): Record<string, unknown> {
  const frame = fake.received.find((m) => m["method"] === method);
  if (frame === undefined) throw new Error(`no ${method} frame was sent`);
  return frame["params"] as Record<string, unknown>;
}

/** How many frames for `method` the fake has received. */
export function countSent(fake: FakeBrowser, method: string): number {
  return sentMethods(fake).filter((m) => m === method).length;
}

/**
 * Resolves once `ready()` holds, re-checking every 5 ms, and fails after `timeoutMs`. Every wait in
 * this file that precedes an assertion that something HAPPENED goes through this. They were fixed
 * sleeps sized for a fast machine, and on a loaded macOS runner the egress test's row landed inside
 * its 60 ms while `Fetch.continueRequest` had not yet reached the fake (2026-10-17, run
 * 39007501201). A fixed sleep remains only before an assertion that something did NOT happen,
 * where a slow runner can make the test pass too easily but never fail it.
 */
export async function until(
  ready: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await ready())) {
    if (Date.now() > deadline) {
      throw new Error(`gave up after ${String(timeoutMs)} ms waiting for ${what}`);
    }
    await Bun.sleep(5);
  }
}

/**
 * Await a rejection and return its message, instead of `await expect(p).rejects.toThrow(...)`.
 *
 * NOT a style preference — `expect(...).rejects` DEADLOCKS every assertion in this file that waits
 * on a CDP round trip. The fake browser is a `Bun.serve` WebSocket in THIS process, and while the
 * runner is inside `.rejects` the server's response is never delivered to the client socket: the
 * command sits until `CdpConnection`'s own 30s ceiling fires, the test hits bun's 5s timeout first,
 * and the failure that surfaces is "timed out" or "connection closed by the gateway" rather than
 * the real error. Reproduced in isolation against a two-line fake server. A `.rejects` assertion
 * over a promise that does NO I/O (see `cdp-session.test.ts`) is unaffected, which is why this
 * helper is local to this file.
 */
export async function rejection(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  throw new Error("expected a rejection, got a resolved promise");
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupBrowserTests() {
  const openLanes: BrowserLane[] = [];

  const servers: FakeBrowser[] = [];

  afterEach(async () => {
    for (const l of openLanes.splice(0)) await l.close().catch(() => undefined);
    for (const s of servers.splice(0)) s.stop();
  });

  async function openAgainstFake(
    opts: {
      readonly db?: Database;
      readonly navigateOrigins?: readonly string[];
      readonly scriptOrigins?: readonly string[];
      readonly runtime?: Partial<BrowserLaneRuntime>;
      readonly configure?: (fake: FakeBrowser) => void;
    } = {},
  ): Promise<{ lane: BrowserLane; fake: FakeBrowser; db: Database; profileDirs: string[] }> {
    const fake = startFakeBrowser();
    servers.push(fake);
    opts.configure?.(fake);
    const db = opts.db ?? makeDb();
    const profileDirs: string[] = [];
    const lane = await openBrowserLane(
      {
        launch: buildChromiumLaunchPolicy({ profileDir: PROFILE }),
        executablePath: "/fake/chrome",
        db,
        sessionId: "sess-1",
        target: {
          navigateOrigins: opts.navigateOrigins ?? ["https://example.com"],
          scriptOrigins: opts.scriptOrigins ?? [],
        },
      },
      {
        spawnBrowser: () => fakeChild(fake.url),
        connect: (url) => new WebSocket(url) as unknown as CdpSocket,
        ensureProfileDir: (d) => profileDirs.push(d),
        launchTimeoutMs: 5_000,
        ...opts.runtime,
      },
    );
    openLanes.push(lane);
    return { lane, fake, db, profileDirs };
  }

  return { openLanes, servers, openAgainstFake };
}
