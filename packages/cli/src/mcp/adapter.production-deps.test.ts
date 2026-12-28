/** The composition `createProductionDeps` builds, with its I/O injected through `ProductionIo`. */

import { describe, expect, test } from "bun:test";
import { testProfileFolders } from "../../test/helpers/platform-folders.ts";
import type { CliPlatformPaths } from "../paths.ts";
import {
  type AdapterDeps,
  createProductionDeps,
  GatewayUnavailableError,
  type IpcCallable,
  type ProductionIo,
} from "./adapter.ts";

// ---- createProductionDeps's composition, with the real I/O swapped for a scripted stand-in ----
//
// `adapter.production-deps-probe.test.ts` proves the DEFAULT wiring end to end, but from a child
// process coverage cannot see. These drive the same composition in-process through `ProductionIo`.

/** A complete paths record whose fields are labels, never touched on disk. */
function scriptedPaths(label: string, demo: boolean): CliPlatformPaths {
  const paths: CliPlatformPaths = {
    ...testProfileFolders(`config-${label}`, `data-${label}`),
    logDir: `log-${label}`,
    socketPath: `paths-socket-${label}`,
    extensionsDir: `extensions-${label}`,
    tempDir: `temp-${label}`,
    sandboxDir: `sandbox-${label}`,
  };
  return demo ? { ...paths, demo: true } : paths;
}

interface IoScript {
  readonly paths: CliPlatformPaths;
  /** What each successive state read returns; the last entry repeats. */
  readonly states: ReadonlyArray<{ readonly socketPath: string; readonly pid: number } | undefined>;
  /** How many leading `connect()` calls reject (each with ECONNREFUSED). */
  readonly refusedConnects?: number;
  /** A method whose call on the FIRST client dies as a dropped transport. */
  readonly droppedMethod?: string;
}

/**
 * A `ProductionIo` that records, in order, every state read (by the `dataDir` it was given), every
 * client construction, connect, call and disconnect (by the socket the client was opened on).
 */
function scriptedIo(script: IoScript): { io: ProductionIo; events: string[] } {
  const events: string[] = [];
  let stateReads = 0;
  let connects = 0;
  let constructed = 0;

  class ScriptedClient implements IpcCallable {
    readonly socketPath: string;
    readonly ordinal: number;

    constructor(socketPath: string) {
      constructed += 1;
      this.ordinal = constructed;
      this.socketPath = socketPath;
      events.push(`new(${socketPath})`);
    }

    connect(): Promise<void> {
      connects += 1;
      if (connects <= (script.refusedConnects ?? 0)) {
        events.push(`connect(${this.socketPath}) refused`);
        return Promise.reject(new Error("ECONNREFUSED"));
      }
      events.push(`connect(${this.socketPath})`);
      return Promise.resolve();
    }

    call<T>(method: string, params?: unknown): Promise<T> {
      events.push(`call(${this.socketPath} ${method} ${JSON.stringify(params) ?? "-"})`);
      if (this.ordinal === 1 && method === script.droppedMethod) {
        return Promise.reject(new Error("IPC connection closed"));
      }
      return Promise.resolve({ answeredBy: this.socketPath } as T);
    }

    disconnect(): Promise<void> {
      events.push(`disconnect(${this.socketPath})`);
      return Promise.resolve();
    }
  }

  const io: ProductionIo = {
    paths: () => script.paths,
    readGatewayState: (paths) => {
      events.push(`readState(${paths.runtimeDir})`);
      const state = script.states[Math.min(stateReads, script.states.length - 1)];
      stateReads += 1;
      return Promise.resolve(state);
    },
    IpcClient: ScriptedClient,
  };
  return { io, events };
}

/** Settle whatever `getClient()` does, as a value: the client, or the error it rejected with. */
async function settle(deps: AdapterDeps): Promise<IpcCallable | Error> {
  try {
    return await deps.getClient();
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
}

const DECLARE_MCP = `session.declareKind ${JSON.stringify({ kind: "mcp" })}`;

describe("createProductionDeps — the composition, with injected I/O", () => {
  test("reads the state from the resolver's paths, opens the socket it names, connects, then declares MCP", async () => {
    const { io, events } = scriptedIo({
      paths: scriptedPaths("A", false),
      states: [{ socketPath: "sock-1", pid: 4242 }],
    });
    const deps = createProductionDeps(io);
    expect(deps.demo).toBe(false);
    // Lazy: building the deps reads nothing and opens nothing.
    expect(events).toEqual([]);

    const client = await deps.getClient();
    // The client is constructed on the STATE's socket (never the paths record's own default), it
    // is connected before anything is sent, and attribution is the first thing on the wire (I29).
    expect(events).toEqual([
      "readState(data-A)",
      "new(sock-1)",
      "connect(sock-1)",
      `call(sock-1 ${DECLARE_MCP})`,
    ]);
    expect(deps.agentToolsDisabledReason?.()).toBeUndefined();

    expect(await client.call<unknown>("connector.listStatus")).toEqual({ answeredBy: "sock-1" });
    // Cached: a second getClient neither re-reads the state nor reconnects.
    expect(await deps.getClient()).toBe(client);
    expect(events.slice(4)).toEqual(["call(sock-1 connector.listStatus -)"]);
  });

  test("with no state file it fails as 'not running' and never builds a client", async () => {
    const { io, events } = scriptedIo({ paths: scriptedPaths("A", false), states: [undefined] });
    const err = await settle(createProductionDeps(io));
    expect(err).toBeInstanceOf(GatewayUnavailableError);
    expect((err as Error).message).toBe(new GatewayUnavailableError({ demo: false }).message);
    expect(events).toEqual(["readState(data-A)"]);
  });

  test("a demo-rooted resolver sets the demo flag, so the same failure names the demo gateway", async () => {
    const real = new GatewayUnavailableError({ demo: false }).message;
    const demo = new GatewayUnavailableError({ demo: true }).message;
    // The two messages genuinely differ, so the equality below is evidence of the demo arm.
    expect(demo).not.toBe(real);

    const { io, events } = scriptedIo({ paths: scriptedPaths("D", true), states: [undefined] });
    const deps = createProductionDeps(io);
    expect(deps.demo).toBe(true);
    const err = await settle(deps);
    expect(err).toBeInstanceOf(GatewayUnavailableError);
    expect((err as Error).message).toBe(demo);
    expect(events).toEqual(["readState(data-D)"]);
  });

  test("demo-rooted, a state file whose socket refuses the connect also names the demo gateway", async () => {
    // The other way to be "not running": a stale state file left by a gateway that has since died.
    // That failure is raised on a different arm than the missing-state one above, so the demo flag
    // has to reach both.
    const { io, events } = scriptedIo({
      paths: scriptedPaths("D", true),
      states: [{ socketPath: "sock-stale", pid: 7 }],
      refusedConnects: 1,
    });
    const err = await settle(createProductionDeps(io));
    expect(err).toBeInstanceOf(GatewayUnavailableError);
    expect((err as Error).message).toBe(new GatewayUnavailableError({ demo: true }).message);
    expect(events).toEqual(["readState(data-D)", "new(sock-stale)", "connect(sock-stale) refused"]);
  });

  test("a client whose connect() fails is never called or handed out; the next attempt starts over", async () => {
    const { io, events } = scriptedIo({
      paths: scriptedPaths("A", false),
      states: [{ socketPath: "sock-1", pid: 1 }],
      refusedConnects: 1,
    });
    const deps = createProductionDeps(io);
    const first = await settle(deps);
    expect(first).toBeInstanceOf(GatewayUnavailableError);
    expect(events).toEqual(["readState(data-A)", "new(sock-1)", "connect(sock-1) refused"]);

    const second = await settle(deps);
    expect(second).not.toBeInstanceOf(Error);
    // A fresh state read and a fresh client — the refused one was dropped, not retried.
    expect(events.slice(3)).toEqual([
      "readState(data-A)",
      "new(sock-1)",
      "connect(sock-1)",
      `call(sock-1 ${DECLARE_MCP})`,
    ]);
  });

  test("after a dropped connection, the next getClient re-reads the state and opens the socket it names NOW", async () => {
    // A restarted gateway listens somewhere new and rewrites its state file; a reconnect that
    // reused the first socket would retry a dead endpoint forever.
    const { io, events } = scriptedIo({
      paths: scriptedPaths("A", false),
      states: [
        { socketPath: "sock-1", pid: 1 },
        { socketPath: "sock-2", pid: 2 },
      ],
      droppedMethod: "index.searchRanked",
    });
    const deps = createProductionDeps(io);
    const first = await deps.getClient();
    await expect(first.call("index.searchRanked", { name: "q" })).rejects.toThrow(
      "IPC connection closed",
    );
    const second = await deps.getClient();
    expect(second).not.toBe(first);
    expect(await second.call<unknown>("connector.listStatus")).toEqual({ answeredBy: "sock-2" });
    expect(events).toEqual([
      "readState(data-A)",
      "new(sock-1)",
      "connect(sock-1)",
      `call(sock-1 ${DECLARE_MCP})`,
      `call(sock-1 index.searchRanked ${JSON.stringify({ name: "q" })})`,
      // The wrapper tears the dead connection down itself.
      "disconnect(sock-1)",
      "readState(data-A)",
      "new(sock-2)",
      "connect(sock-2)",
      `call(sock-2 ${DECLARE_MCP})`,
      "call(sock-2 connector.listStatus -)",
    ]);
  });
});
