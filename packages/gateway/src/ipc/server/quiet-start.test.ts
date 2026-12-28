/**
 * The quiet start of the named pipe: until the owner-only rule has settled, a connection is served
 * from its first byte. Runs on every platform, on a unix socket where there are no named pipes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ClientSession, SessionWrite } from "../session.ts";
import type { PipeOwnerOptions } from "./quiet-start.ts";
import {
  startWin32NetServer,
  type Win32ListenerHandle,
  type Win32ServerFault,
  win32FaultText,
} from "./socket-listeners.ts";

type Session = { write: SessionWrite; pushed: string };
type Client = {
  sock: net.Socket;
  heard: () => string;
  connected: Promise<void>;
  closed: Promise<void>;
};

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function listenPath(): string {
  if (process.platform === "win32") return `\\\\.\\pipe\\nimbus-quiet-${crypto.randomUUID()}`;
  const dir = mkdtempSync(join(tmpdir(), "nimbus-quiet-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "g.sock");
}

/** An interval that fires when the test says so, so no assertion depends on a clock. */
function manualTicks() {
  let run: (() => void) | undefined;
  return {
    every: (tick: () => void): (() => void) => {
      run = tick;
      return () => {
        run = undefined;
      };
    },
    tick: (times = 1): void => {
      for (let i = 0; i < times; i++) run?.();
    },
    running: (): boolean => run !== undefined,
  };
}

/** Waits for a condition; the test's own timeout is the only bound. */
async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await Bun.sleep(2);
}

async function start(options: PipeOwnerOptions) {
  const path = listenPath();
  const sessions: Session[] = [];
  const faults: Win32ServerFault[] = [];
  const attach = (write: SessionWrite): ClientSession => {
    const session: Session = { write, pushed: "" };
    sessions.push(session);
    return {
      push: (data: Uint8Array) => {
        session.pushed += new TextDecoder().decode(data);
      },
      endInput: () => {},
      dispose: () => {},
    } as unknown as ClientSession;
  };
  const handle: Win32ListenerHandle = await startWin32NetServer(
    path,
    attach,
    (fault) => faults.push(fault),
    options,
  );
  cleanups.push(async () => {
    handle.markExpectedClose();
    handle.unregisterListener();
    for (const sock of handle.winSockets) sock.destroy();
    if (handle.netServer.listening) {
      await new Promise<void>((resolve) => handle.netServer.close(() => resolve()));
    }
  });
  const broadcast = (line: string): void => {
    for (const session of sessions) session.write(line);
  };
  return { path, handle, sessions, faults, broadcast };
}

function connect(path: string): Client {
  const sock = net.createConnection(path);
  let heard = "";
  sock.on("data", (chunk: Buffer) => {
    heard += chunk.toString("utf8");
  });
  sock.on("error", () => {});
  const connected = new Promise<void>((resolve) => sock.once("connect", () => resolve()));
  const closed = new Promise<void>((resolve) => sock.once("close", () => resolve()));
  cleanups.push(() => {
    sock.destroy();
  });
  return { sock, heard: () => heard, connected, closed };
}

/** A client that only listens, once the server has it (held or served). */
async function silent(path: string, handle: Win32ListenerHandle): Promise<Client> {
  const before = handle.winSockets.size;
  const client = connect(path);
  await client.connected;
  await until(() => handle.winSockets.size > before);
  return client;
}

const held = (handle: Win32ListenerHandle): number =>
  [...handle.winSockets].filter((s) => !s.destroyed).length;

const ruleInForce = (): void => {};

describe("quiet start: the rule is set at once", () => {
  test("a client that says nothing receives no broadcast and is closed after five ticks", async () => {
    const ticks = manualTicks();
    const server = await start({ rule: ruleInForce, every: ticks.every });
    const client = await silent(server.path, server.handle);

    server.broadcast("news\n");
    ticks.tick(4);
    expect(server.sessions).toHaveLength(0);
    expect(held(server.handle)).toBe(1);
    ticks.tick();
    await client.closed;

    expect(client.heard()).toBe("");
    expect(server.sessions).toHaveLength(0);
    expect(ticks.running()).toBe(false);
  });

  test("a client that sends a line is served from that line on, broadcasts included", async () => {
    const ticks = manualTicks();
    const server = await start({ rule: ruleInForce, every: ticks.every });
    const client = connect(server.path);
    client.sock.write("hello\n");
    await until(() => server.sessions[0]?.pushed === "hello\n");

    ticks.tick(10);
    server.broadcast("news\n");
    await until(() => client.heard() === "news\n");
    client.sock.write("again\n");
    await until(() => server.sessions[0]?.pushed === "hello\nagain\n");
    expect(server.sessions).toHaveLength(1);
  });

  test("the quiet time lasts three ticks, and then a client that only listens is served", async () => {
    const ticks = manualTicks();
    const server = await start({ rule: ruleInForce, every: ticks.every });
    ticks.tick(2);
    await silent(server.path, server.handle);
    expect(server.sessions).toHaveLength(0);

    ticks.tick();
    const late = connect(server.path);
    await until(() => server.sessions.length === 1);
    server.broadcast("news\n");
    await until(() => late.heard() === "news\n");
  });

  test("a client from the last tick of the quiet time is served when it speaks a tick later", async () => {
    const ticks = manualTicks();
    const server = await start({ rule: ruleInForce, every: ticks.every });
    ticks.tick(2);
    const client = await silent(server.path, server.handle);
    // Its five ticks count from when it came in, not from the listen.
    ticks.tick(4);
    expect(held(server.handle)).toBe(1);

    client.sock.write("hello\n");
    await until(() => server.sessions[0]?.pushed === "hello\n");
    server.broadcast("news\n");
    await until(() => client.heard() === "news\n");
  });

  test("the real interval closes a silent client and ends the quiet time", async () => {
    const server = await start({ rule: ruleInForce, tickMs: 20 });
    const early = connect(server.path);
    await early.closed;
    expect(early.heard()).toBe("");
    expect(server.sessions).toHaveLength(0);

    // The first client outlived five ticks, so the quiet time is over.
    const late = connect(server.path);
    await until(() => server.sessions.length === 1);
    server.broadcast("news\n");
    await until(() => late.heard() === "news\n");
  });
});

describe("quiet start: the rule cannot be set", () => {
  function failing(times: number) {
    let calls = 0;
    return {
      rule: (): void => {
        calls += 1;
        if (calls <= times) throw new Error("SetKernelObjectSecurity failed");
      },
      calls: (): number => calls,
    };
  }

  test("the start succeeds, one event carries the error, and only a client that speaks is served", async () => {
    const ticks = manualTicks();
    const rule = failing(Number.POSITIVE_INFINITY);
    const server = await start({ rule: rule.rule, every: ticks.every });
    expect(server.handle.netServer.listening).toBe(true);

    const mute = await silent(server.path, server.handle);
    const speaking = connect(server.path);
    speaking.sock.write("hello\n");
    await until(() => server.sessions[0]?.pushed === "hello\n");
    server.broadcast("news\n");
    await until(() => speaking.heard() === "news\n");

    ticks.tick(5);
    await mute.closed;
    expect(mute.heard()).toBe("");
    expect(rule.calls()).toBe(2);

    ticks.tick(5);
    expect(rule.calls()).toBe(3);
    expect(server.faults.map((f) => [f.event, f.error?.message])).toEqual([
      ["rule_not_set", "SetKernelObjectSecurity failed"],
    ]);
    // The quiet time goes on.
    expect(ticks.running()).toBe(true);
  });

  test("when a later try succeeds, a client that only listens is served three ticks later", async () => {
    const ticks = manualTicks();
    const rule = failing(1);
    const server = await start({ rule: rule.rule, every: ticks.every });
    ticks.tick(4);
    expect(rule.calls()).toBe(1);
    ticks.tick();
    expect(rule.calls()).toBe(2);

    ticks.tick(2);
    await silent(server.path, server.handle);
    expect(server.sessions).toHaveLength(0);
    ticks.tick();
    connect(server.path);
    await until(() => server.sessions.length === 1);

    ticks.tick(20);
    expect(rule.calls()).toBe(2);
    expect(ticks.running()).toBe(false);
  });

  test("a thrown value that is not an Error is still carried", async () => {
    const server = await start({
      rule: (): void => {
        throw "no advapi32";
      },
      every: manualTicks().every,
    });
    expect(server.faults[0]?.error?.message).toBe("no advapi32");
  });
});

describe("quiet start: the end", () => {
  test("markExpectedClose() alone closes the held connections and ends the interval", async () => {
    const ticks = manualTicks();
    const server = await start({ rule: ruleInForce, every: ticks.every });
    const client = await silent(server.path, server.handle);

    server.handle.markExpectedClose();
    expect(ticks.running()).toBe(false);
    await client.closed;
    await new Promise<void>((resolve) => server.handle.netServer.close(() => resolve()));
    expect(server.faults).toEqual([]);
  });

  test("an unrequested close ends the interval", async () => {
    const ticks = manualTicks();
    const server = await start({ rule: ruleInForce, every: ticks.every });
    await new Promise<void>((resolve) => server.handle.netServer.close(() => resolve()));
    expect(ticks.running()).toBe(false);
    expect(server.faults.map((f) => f.event)).toEqual(["close"]);
  });

  test("a held client that leaves is forgotten", async () => {
    const ticks = manualTicks();
    const server = await start({ rule: ruleInForce, every: ticks.every });
    const client = await silent(server.path, server.handle);
    client.sock.destroy();
    await until(() => server.handle.winSockets.size === 0);
    ticks.tick(3);
    expect(ticks.running()).toBe(false);
    expect(server.sessions).toHaveLength(0);
  });

  test("an error on a held connection is handled, and the connection is forgotten", async () => {
    const server = await start({ rule: ruleInForce, every: manualTicks().every });
    await silent(server.path, server.handle);
    const [accepted] = server.handle.winSockets;
    // Throws here when nothing listens for it.
    accepted?.emit("error", new Error("reset"));
    expect(server.handle.winSockets.size).toBe(0);
  });

  test("without a rule a connection is served at once", async () => {
    const ticks = manualTicks();
    const server = await start({ every: ticks.every });
    expect(ticks.running()).toBe(false);
    connect(server.path);
    await until(() => server.sessions.length === 1);
  });
});

describe("win32FaultText", () => {
  test("a fault of the listening pipe says what clients will see", () => {
    for (const event of ["error", "close"] as const) {
      expect(win32FaultText({ event })).toBe(
        `IPC named-pipe server ${event} after listen — clients will see ENOENT`,
      );
    }
  });

  test("a rule that is not set says nothing about ENOENT", () => {
    const text = win32FaultText({ event: "rule_not_set" });
    expect(text).not.toContain("ENOENT");
    expect(text).toContain("owner-only");
  });
});
