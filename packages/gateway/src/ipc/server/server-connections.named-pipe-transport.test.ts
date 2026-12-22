import { describe, expect, spyOn, test } from "bun:test";
import net from "node:net";
import { type ListenerReport, processListeners } from "../../locality/listener-registry.ts";
import { createMockVault } from "../../vault/mock.ts";
import { LineClient } from "../testing/server-connections.test-helpers.ts";
import { createIpcServer } from "./server.ts";
import {
  ObservedKinds,
  setupServerConnectionsTests,
} from "./testing/server-connections.test-helpers.ts";

const { servers, listenPath } = setupServerConnectionsTests();

describe("createIpcServer — the node:net transport arm (Windows' named-pipe transport)", () => {
  /**
   * Forces `"win32"` and counts how often the server asked. Both transports register the same
   * `ipc` listener and answer the same pings, so on Linux/macOS nothing below could tell the arms
   * apart: a `start()` that went back to calling `platform()` directly would quietly serve these
   * tests from the Bun unix arm, and CI's (Linux-only) coverage of the named-pipe arm would vanish
   * with every test still green. Asserting the seam was consulted closes that.
   */
  function forcedWin32(): {
    readonly platform: () => NodeJS.Platform;
    readonly asked: () => number;
  } {
    let asked = 0;
    return {
      platform: () => {
        asked++;
        return "win32";
      },
      asked: () => asked,
    };
  }

  function ipcListenersAt(path: string): string[] {
    // Filtered by OUR OWN address: `processListeners` is process-global.
    return processListeners
      .live()
      .filter((l) => l.address === path)
      .map((l) => l.name);
  }

  /**
   * Records each probe registered with the process-wide listener registry and whether its
   * unregister function was called. `live()` alone cannot show that `stop()` unregistered the
   * pipe: its probe reads `netServer.listening` live, so a closed pipe drops out of `live()`
   * whether or not anything unregistered it, and a leaked registration would go unseen.
   * Restored in the test's `finally` — the registry is shared by the whole process.
   */
  function trackRegistrations(): {
    readonly registeredFor: (path: string) => Array<{ readonly unregistered: boolean }>;
    readonly restore: () => void;
  } {
    const realRegister = processListeners.register;
    const records: Array<{
      readonly probe: () => ListenerReport | null;
      unregistered: boolean;
    }> = [];
    const spy = spyOn(processListeners, "register").mockImplementation((probe) => {
      const record = { probe, unregistered: false };
      records.push(record);
      const unregister = realRegister.call(processListeners, probe);
      return () => {
        record.unregistered = true;
        unregister();
      };
    });
    return {
      // Read while the listener is up: a probe names its address only while listening.
      registeredFor: (path) => records.filter((r) => r.probe()?.address === path),
      restore: () => spy.mockRestore(),
    };
  }

  test("serves requests, registers its listener, and stop() drops live clients and unregisters", async () => {
    const registry = trackRegistrations();
    try {
      const path = listenPath();
      const host = forcedWin32();
      const server = createIpcServer(
        { listenPath: path, vault: createMockVault(), version: "0.0.0-net-arm" },
        host.platform,
      );
      servers.push(server);
      await server.start();
      expect(host.asked()).toBeGreaterThan(0);
      expect(ipcListenersAt(path)).toEqual(["ipc"]);
      const ours = registry.registeredFor(path);
      expect(ours).toHaveLength(1);

      const client = await LineClient.connect(path);
      client.send({ jsonrpc: "2.0", id: 7, method: "gateway.ping", params: {} });
      const pong = await client.next((m) => m["id"] === 7);
      expect(pong["result"]).toMatchObject({ version: "0.0.0-net-arm" });

      const clientClosed = new Promise<void>((resolve) =>
        client.socket.once("close", () => resolve()),
      );
      expect(ours[0]?.unregistered).toBe(false);
      await server.stop();
      // stop() destroys every live client socket rather than waiting for clients to leave.
      await clientClosed;
      expect(ipcListenersAt(path)).toEqual([]);
      expect(ours[0]?.unregistered).toBe(true);

      // A second stop() has nothing left to close and must not throw.
      await expect(server.stop()).resolves.toBeUndefined();
    } finally {
      registry.restore();
    }
  });

  test("a client that has already disconnected is not in the way of stop()", async () => {
    const path = listenPath();
    const kinds = new ObservedKinds();
    const host = forcedWin32();
    const server = createIpcServer(
      { listenPath: path, vault: createMockVault(), version: "0.0.0-net-arm", clientKinds: kinds },
      host.platform,
    );
    servers.push(server);
    await server.start();
    expect(host.asked()).toBeGreaterThan(0);

    const client = await LineClient.connect(path);
    client.send({ jsonrpc: "2.0", id: 1, method: "gateway.ping", params: {} });
    await client.next((m) => m["id"] === 1);
    client.socket.destroy();
    await kinds.disposed.promise;

    await expect(server.stop()).resolves.toBeUndefined();
    expect(ipcListenersAt(path)).toEqual([]);
  });

  /**
   * Hands back the next `node:net` server created, so a test can fault the pipe server
   * `createIpcServer` keeps private. Restored in the test's `finally` — `node:net` is shared by the
   * whole process.
   */
  function captureNextNetServer(): {
    readonly server: () => net.Server;
    readonly restore: () => void;
  } {
    const realCreateServer = net.createServer;
    let created: net.Server | undefined;
    const spy = spyOn(net, "createServer").mockImplementation(((...args: unknown[]) => {
      const server = (realCreateServer as (...a: unknown[]) => net.Server).apply(net, args);
      created ??= server;
      return server;
    }) as unknown as typeof net.createServer);
    return {
      server: () => {
        if (created === undefined) throw new Error("createIpcServer opened no node:net server");
        return created;
      },
      restore: () => spy.mockRestore(),
    };
  }

  /** The `ipc-pipe` lines written to stderr, parsed; every other write passes through untouched. */
  function captureIpcPipeLog(): {
    readonly lines: () => Array<Record<string, unknown>>;
    readonly restore: () => void;
  } {
    const raw: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr) as (...args: unknown[]) => boolean;
    const spy = spyOn(process.stderr, "write").mockImplementation(((
      chunk: unknown,
      ...rest: unknown[]
    ) => {
      if (typeof chunk === "string" && chunk.includes('"name":"ipc-pipe"')) {
        raw.push(chunk);
        return true;
      }
      return realWrite(chunk, ...rest);
    }) as unknown as typeof process.stderr.write);
    return {
      lines: () => raw.map((line) => JSON.parse(line) as Record<string, unknown>),
      restore: () => spy.mockRestore(),
    };
  }

  test("a pipe server that faults after listen is logged, one pino line per fault", async () => {
    // Clients of a dead pipe see only ENOENT, so this line is the one record of why: it must name
    // the pipe and carry the error.
    const log = captureIpcPipeLog();
    const pipe = captureNextNetServer();
    try {
      const path = listenPath();
      const host = forcedWin32();
      const server = createIpcServer(
        { listenPath: path, vault: createMockVault(), version: "0.0.0-net-arm" },
        host.platform,
      );
      servers.push(server);
      await server.start();
      pipe.restore();
      const netServer = pipe.server();
      expect(log.lines()).toEqual([]);

      const withStack = new Error("pipe handle invalidated");
      netServer.emit("error", withStack);
      // An error object that lost its stack is still logged — as the error itself.
      const noStack = new Error("pipe handle gone");
      Object.defineProperty(noStack, "stack", { value: undefined });
      netServer.emit("error", noStack);
      // An unrequested close, as when the pipe is torn down out from under the gateway.
      await new Promise<void>((resolve) => {
        netServer.close(() => resolve());
      });
      // The registry probe reads the server live: the closed pipe is no longer advertised as open.
      expect(ipcListenersAt(path)).toEqual([]);

      const shape = (event: string, err: unknown): Record<string, unknown> => ({
        level: 50,
        time: expect.any(Number),
        pid: process.pid,
        name: "ipc-pipe",
        event: `pipe_server_${event}`,
        listenPath: path,
        err,
        msg: `IPC named-pipe server ${event} after listen — clients will see ENOENT`,
      });
      expect(log.lines()).toEqual([
        shape("error", expect.stringContaining("Error: pipe handle invalidated\n")),
        shape("error", "Error: pipe handle gone"),
        shape("close", null),
      ]);

      // A gateway shutting down after the fault must not hang on the server that is already gone,
      // and closing it on purpose is not a further fault.
      await expect(server.stop()).resolves.toBeUndefined();
      expect(log.lines()).toHaveLength(3);
    } finally {
      pipe.restore();
      log.restore();
    }
  });

  test("a deliberate stop() of a live pipe server is not logged as a fault", async () => {
    const log = captureIpcPipeLog();
    try {
      const path = listenPath();
      const host = forcedWin32();
      const server = createIpcServer(
        { listenPath: path, vault: createMockVault(), version: "0.0.0-net-arm" },
        host.platform,
      );
      servers.push(server);
      await server.start();
      expect(host.asked()).toBeGreaterThan(0);
      const client = await LineClient.connect(path);
      client.send({ jsonrpc: "2.0", id: 1, method: "gateway.ping", params: {} });
      await client.next((m) => m["id"] === 1);

      await server.stop();
      expect(ipcListenersAt(path)).toEqual([]);
      expect(log.lines()).toEqual([]);
    } finally {
      log.restore();
    }
  });
});
