/**
 * The role's two stop ladders (handshake-process.ts header): EOF alone keeps the long 5 s / 2 s
 * ladder, but a stop SIGNAL to the role — first, or during either grace — SIGTERMs the child at once
 * and SIGKILLs it `signalGraceMs` later at most, so the whole escalation fits inside the MCP SDK's
 * own 2 s SIGTERM-to-SIGKILL window (`StdioClientTransport.close()`: stdin end, 2 s, SIGTERM, 2 s,
 * SIGKILL). The last test drives the real role with that real `close()`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";

import { HANDSHAKE_DECLARED_ENV } from "../handshake-spec.ts";
import {
  DECLARED,
  harness,
  isAlive,
  killLiveHarnessChildren,
  spawnFixture,
  waitFor,
  watchStderr,
} from "./__fixtures__/process-harness.ts";
import { type StopBounds, stopChild } from "./handshake-process.ts";

const FIXTURE = join(import.meta.dir, "__fixtures__", "hello-child.ts");

// A test that fails before its own teardown must not leave a fixture running.
afterEach(killLiveHarnessChildren);

/** Long EOF ladder, short signal grace: any stop that ends well inside 10 s took the signal ladder. */
const LONG: StopBounds = { eofGraceMs: 10_000, termGraceMs: 10_000, signalGraceMs: 300 };
const IS_WIN = process.platform === "win32";

type Kill = { signal: string; at: number };
/** Records every `kill` the code under test sends, with its time. */
function spyKills(child: ChildProcess): Kill[] {
  const kills: Kill[] = [];
  const kill = child.kill.bind(child);
  child.kill = (signal?: NodeJS.Signals | number) => {
    kills.push({ signal: String(signal), at: Date.now() });
    return kill(signal);
  };
  return kills;
}

function trigger(): { fired: Promise<void>; fire: () => void } {
  let fire = (): void => {};
  const fired = new Promise<void>((r) => {
    fire = r;
  });
  return { fired, fire };
}

describe("stopChild with a stop signal", () => {
  test("a signal during the EOF grace SIGTERMs at once, not when the grace runs out", async () => {
    const child = spawnFixture(FIXTURE, "ignore-eof");
    const pid = await watchStderr(child).pid;
    const kills = spyKills(child);
    const signal = trigger();
    const started = Date.now();
    const stopped = stopChild(child, LONG, signal.fired);
    await Bun.sleep(200);
    const signalledAt = Date.now();
    signal.fire();
    await stopped;
    expect(kills[0]?.signal).toBe("SIGTERM");
    expect((kills[0]?.at ?? Number.POSITIVE_INFINITY) - signalledAt).toBeLessThan(500);
    expect(Date.now() - started).toBeLessThan(LONG.eofGraceMs);
    expect(isAlive(pid)).toBe(false);
  }, 15_000);

  test("a signal that came first SIGTERMs straight after the stdin end", async () => {
    const child = spawnFixture(FIXTURE, "ignore-eof");
    const pid = await watchStderr(child).pid;
    const kills = spyKills(child);
    const started = Date.now();
    await stopChild(child, LONG, Promise.resolve());
    expect(kills[0]?.signal).toBe("SIGTERM");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(isAlive(pid)).toBe(false);
  }, 15_000);

  // POSIX only: on Windows `kill("SIGTERM")` is TerminateProcess, which a child cannot ignore, so
  // the SIGKILL step is unreachable there.
  test.skipIf(IS_WIN)(
    "a child that ignores SIGTERM is SIGKILLed signalGraceMs after the signal",
    async () => {
      const child = spawnFixture(FIXTURE, "ignore-term");
      const pid = await watchStderr(child).pid;
      const kills = spyKills(child);
      const started = Date.now();
      const code = await stopChild(child, LONG, Promise.resolve());
      expect(kills.map((k) => k.signal)).toEqual(["SIGTERM", "SIGKILL"]);
      expect(code).toBeNull();
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(isAlive(pid)).toBe(false);
    },
    15_000,
  );

  test.skipIf(IS_WIN)(
    "a signal during the SIGTERM grace brings the SIGKILL forward",
    async () => {
      const child = spawnFixture(FIXTURE, "ignore-term");
      const pid = await watchStderr(child).pid;
      const kills = spyKills(child);
      const signal = trigger();
      const started = Date.now();
      const stopped = stopChild(
        child,
        { eofGraceMs: 200, termGraceMs: 10_000, signalGraceMs: 300 },
        signal.fired,
      );
      await waitFor(() => kills.length === 1);
      signal.fire();
      await stopped;
      expect(kills.map((k) => k.signal)).toEqual(["SIGTERM", "SIGKILL"]);
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(isAlive(pid)).toBe(false);
    },
    15_000,
  );
});

describe("runHandshakeProcess with a stop signal", () => {
  test("a signal during the refusal's EOF grace ends it at once", async () => {
    const h = harness(FIXTURE, "ignore-eof", DECLARED, { timeoutMs: 300, stopBounds: LONG });
    const pid = await (await h.spawned).pid;
    // The timeout refused; the EOF grace (10 s) is now running.
    await waitFor(() => h.stderr.length > 0);
    const started = Date.now();
    h.stop();
    expect(await h.code).toBe(20);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(isAlive(pid)).toBe(false);
  }, 15_000);

  test("after the handshake, a signal during an EOF-started stop escalates it", async () => {
    const h = harness(FIXTURE, "stubborn", DECLARED, { stopBounds: LONG });
    const pid = await (await h.spawned).pid;
    await Bun.sleep(500); // its hello is the first thing it writes
    h.parentIn.end(); // EOF: the long ladder starts, and `stubborn` ignores it
    await Bun.sleep(200);
    const started = Date.now();
    h.stop();
    const code = await h.code;
    expect(Date.now() - started).toBeLessThan(3_000);
    // 20 would mean the phase refused: this was the relay's stop.
    expect(code).not.toBe(20);
    if (!IS_WIN) expect(code).toBe(143);
    expect(isAlive(pid)).toBe(false);
  }, 15_000);

  test("after the handshake, a signal first SIGTERMs the child at once", async () => {
    const h = harness(FIXTURE, "stubborn", DECLARED, { stopBounds: LONG });
    const pid = await (await h.spawned).pid;
    await Bun.sleep(500);
    const started = Date.now();
    h.stop();
    const code = await h.code;
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(code).not.toBe(20);
    if (!IS_WIN) expect(code).toBe(143);
    expect(isAlive(pid)).toBe(false);
  }, 15_000);

  test("an error on the role's stdout lets a child mid-write finish and exit cleanly", async () => {
    // `big` writes 2 MiB in one write. `pipe` unpipes on the destination's error and leaves the
    // source paused, so without the discard `big` would block on a full pipe until SIGTERM.
    const h = harness(FIXTURE, "big", DECLARED, { slowParentOut: true, stopBounds: LONG });
    await waitFor(() => h.outBytes().length > 0);
    h.parentOut.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    expect(await h.code).toBe(0);
  }, 15_000);
});

/** The slice of the MCP SDK's `StdioClientTransport` this test drives. */
interface StdioTransport {
  start(): Promise<void>;
  close(): Promise<void>;
  readonly stderr: NodeJS.ReadableStream | null;
}
type StdioTransportCtor = new (params: {
  command: string;
  args: string[];
  env: Record<string, string>;
  stderr: "pipe";
}) => StdioTransport;

/**
 * The transport `MCPClient` stops extensions with: `@modelcontextprotocol/client/stdio`, resolved
 * through `@mastra/mcp` because the gateway depends on it only through Mastra.
 */
async function loadStdioTransport(): Promise<StdioTransportCtor> {
  const mastra = Bun.resolveSync("@mastra/mcp", import.meta.dir);
  const mod: unknown = await import(
    Bun.resolveSync("@modelcontextprotocol/client/stdio", dirname(mastra))
  );
  const ctor = (mod as { StdioClientTransport?: unknown }).StdioClientTransport;
  if (typeof ctor !== "function") throw new Error("StdioClientTransport not found");
  return ctor as StdioTransportCtor;
}

// POSIX only: the regression is POSIX signal semantics. On Windows the SDK's SIGTERM is
// TerminateProcess on the role, which no handler can see, so the role's ladder never runs there.
test.skipIf(IS_WIN)(
  "MCPClient's own close() leaves no EOF-ignoring extension behind",
  async () => {
    const Transport = await loadStdioTransport();
    const env: Record<string, string> = { [HANDSHAKE_DECLARED_ENV]: '["1"]' };
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] ??= v;
    const transport = new Transport({
      command: process.execPath,
      args: [
        join(import.meta.dir, "..", "..", "index.ts"),
        "__nimbus-handshake",
        process.execPath,
        FIXTURE,
        "stubborn",
      ],
      env,
      stderr: "pipe",
    });
    let text = "";
    await transport.start();
    transport.stderr?.on("data", (b: Buffer) => {
      text += b.toString("utf8");
    });
    await waitFor(() => /pid=\d+/.test(text));
    const pid = Number(/pid=(\d+)/.exec(text)?.[1]);
    await Bun.sleep(500); // handshake done; now in the relay
    await transport.close();
    try {
      await waitFor(() => !isAlive(pid), 5_000);
    } finally {
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
    }
    expect(isAlive(pid)).toBe(false);
  },
  20_000,
);
