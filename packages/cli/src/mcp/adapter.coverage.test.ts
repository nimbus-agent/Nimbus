/**
 * Coverage for the parts of `adapter.ts` the main suites never reach: the tool registration callback,
 * the `disconnect` forwarding, and connection state they reach but never pin.
 */

import { describe, expect, test } from "bun:test";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { McpServer } from "@nimbus-dev/sdk/mcp-server";
import {
  type AdapterDeps,
  AGENT_TOOLS_UNSUPPORTED_MESSAGE,
  buildMcpServer,
  buildMcpServerForGateway,
  createDeps,
  type IpcCallable,
  TOOL_SPECS,
  type ToolSpec,
} from "./adapter.ts";
import { supportsNotifications } from "./client-surface.ts";
import { captureStderr, envFor, firstText } from "./testing/adapter.test-helpers.ts";
import { connectUpstreamClient } from "./upstream-client.test-helpers.ts";

type RecordedCall = { method: string; params: unknown };

/** A connected gateway that answers every call with `result` and records what it was asked. */
function recordingDeps(result: unknown): { deps: AdapterDeps; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const client: IpcCallable = {
    call: <T>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      return Promise.resolve(result as T);
    },
    disconnect: () => Promise.resolve(),
  };
  return { deps: { getClient: () => Promise.resolve(client) }, calls };
}

function spec(name: string): ToolSpec {
  const found = TOOL_SPECS.find((s) => s.name === name);
  if (found === undefined) {
    throw new Error(`no tool spec ${name}`);
  }
  return found;
}

describe("the client getClient() hands out — connection teardown", () => {
  test("closes the raw connection, once per call", async () => {
    let disconnects = 0;
    const raw: IpcCallable = {
      call: <T>(): Promise<T> => Promise.resolve({} as T),
      disconnect: () => {
        disconnects += 1;
        return Promise.resolve();
      },
    };
    const client = await createDeps(envFor(raw)).getClient();
    expect(disconnects).toBe(0);
    await client.disconnect();
    expect(disconnects).toBe(1);
  });

  test("surfaces the raw connection's disconnect failure rather than swallowing it", async () => {
    const failure = new Error("pipe already closed");
    const raw: IpcCallable = {
      call: <T>(): Promise<T> => Promise.resolve({} as T),
      disconnect: () => Promise.reject(failure),
    };
    const client = await createDeps(envFor(raw)).getClient();
    await expect(client.disconnect()).rejects.toBe(failure);
  });

  test("after a dropped call, a failing teardown is swallowed and the caller sees the drop", async () => {
    // The wrapper tears the dead connection down itself (fire-and-forget). If that teardown also
    // fails, the failure must not escape as an unhandled rejection, and must not replace the error
    // the caller is actually owed.
    let teardowns = 0;
    let connects = 0;
    const raw: IpcCallable = {
      call: <T>(method: string): Promise<T> =>
        method === "session.declareKind"
          ? Promise.resolve({} as T)
          : Promise.reject(new Error("IPC connection closed")),
      disconnect: () => {
        teardowns += 1;
        return Promise.reject(new Error("socket already destroyed"));
      },
    };
    const deps = createDeps({
      readState: () => Promise.resolve({ socketPath: "unused-by-the-fake" }),
      connect: () => {
        connects += 1;
        return Promise.resolve(raw);
      },
    });
    const client = await deps.getClient();
    const err = await client.call("index.searchRanked", {}).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("IPC connection closed");
    expect(teardowns).toBe(1);
    // Let the rejected teardown settle inside this test, so an unswallowed rejection fails HERE.
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    // The drop also invalidated the cache: the next getClient opens a fresh connection.
    await deps.getClient();
    expect(connects).toBe(2);
  });
});

describe("the cached connection — what must not outlive it", () => {
  test("an unexpected transport close drops the cached client, so the next getClient reconnects", async () => {
    // A gateway that dies while NO call is in flight is seen only through onClose; if that did not
    // invalidate the cache, every later tool call would be handed the dead client.
    let fireClose: ((err: Error) => void) | undefined;
    let connects = 0;
    const raw = {
      call: <T>(): Promise<T> => Promise.resolve({} as T),
      disconnect: (): Promise<void> => Promise.resolve(),
      onClose(handler: (err: Error) => void): void {
        fireClose = handler;
      },
      offClose(_handler: (err: Error) => void): void {},
    };
    const deps = createDeps({
      readState: () => Promise.resolve({ socketPath: "unused-by-the-fake" }),
      connect: () => {
        connects += 1;
        return Promise.resolve(raw);
      },
    });
    const first = await deps.getClient();
    // Control: while the connection is healthy, the client is cached.
    expect(await deps.getClient()).toBe(first);
    expect(connects).toBe(1);
    expect(fireClose).toBeDefined();

    fireClose?.(new Error("IPC connection closed"));
    const second = await deps.getClient();
    expect(connects).toBe(2);
    expect(second).not.toBe(first);
  });

  test("an upgraded gateway reached on reconnect re-enables the agent tools an old one disabled", async () => {
    // The first connection reaches a gateway too old for session.declareKind, so the agent tools
    // are withheld; that connection then drops, and the next one reaches a gateway that accepts it.
    // Withholding is a property of the CONNECTION, so it must not survive into the new one.
    const peeks: unknown[] = [];
    const oldGateway: IpcCallable = {
      call: <T>(method: string): Promise<T> =>
        Promise.reject(
          new Error(
            method === "session.declareKind" ? "Method not found" : "IPC connection closed",
          ),
        ),
      disconnect: () => Promise.resolve(),
    };
    const upgraded: IpcCallable = {
      call: <T>(method: string, params?: unknown): Promise<T> => {
        if (method === "agents.whyPeek") {
          peeks.push(params);
        }
        return Promise.resolve({ summary: "added in #12" } as T);
      },
      disconnect: () => Promise.resolve(),
    };
    const gateways = [oldGateway, upgraded];
    const deps = createDeps({
      readState: () => Promise.resolve({ socketPath: "unused-by-the-fake" }),
      connect: () => {
        const next = gateways.shift();
        return next === undefined
          ? Promise.reject(new Error("no further gateway scripted"))
          : Promise.resolve(next);
      },
    });

    const { result: first, stderr } = await captureStderr(() => deps.getClient());
    expect(stderr).toContain("agent tools are DISABLED");
    expect(deps.agentToolsDisabledReason?.()).toBe(AGENT_TOOLS_UNSUPPORTED_MESSAGE);
    const withheld = await spec("peekWhy").run(deps, { ref: "src/a.ts" });
    expect(withheld.isError).toBe(true);
    expect(firstText(withheld)).toBe(AGENT_TOOLS_UNSUPPORTED_MESSAGE);

    await expect(first.call("index.searchRanked", {})).rejects.toThrow("IPC connection closed");
    const second = await deps.getClient();
    expect(second).not.toBe(first);
    expect(deps.agentToolsDisabledReason?.()).toBeUndefined();
    const served = await spec("peekWhy").run(deps, { ref: "src/a.ts" });
    expect(served.isError).toBeUndefined();
    expect(firstText(served)).toContain("added in #12");
    expect(peeks).toEqual([{ ref: "src/a.ts" }]);
  });

  test("offNotification reaches the raw client as a method call, with the raw client as `this`", async () => {
    // The real IPC client is a class whose methods read their own state through `this`. Forwarding
    // the bare function would detach it, so unbinding a brief listener would throw instead.
    class HandlerTable implements IpcCallable {
      private readonly handlers = new Map<string, Set<(params: unknown) => void>>();

      call<T>(): Promise<T> {
        return Promise.resolve({} as T);
      }

      disconnect(): Promise<void> {
        return Promise.resolve();
      }

      onNotification(method: string, handler: (params: unknown) => void): void {
        const set = this.handlers.get(method) ?? new Set<(params: unknown) => void>();
        set.add(handler);
        this.handlers.set(method, set);
      }

      offNotification(method: string, handler: (params: unknown) => void): void {
        this.handlers.get(method)?.delete(handler);
      }

      count(method: string): number {
        return this.handlers.get(method)?.size ?? 0;
      }
    }
    const raw = new HandlerTable();
    const client = await createDeps(envFor(raw)).getClient();
    if (!supportsNotifications(client) || client.offNotification === undefined) {
      throw new Error("the client getClient() handed out lost the raw client's notification API");
    }
    const handler = (): void => {};
    client.onNotification("why.briefReady", handler);
    expect(raw.count("why.briefReady")).toBe(1);
    client.offNotification("why.briefReady", handler);
    expect(raw.count("why.briefReady")).toBe(0);
  });
});

describe("tools run directly, without the SDK's schema validation in front", () => {
  // `run` is exported and reachable without zod (unit callers, future in-process callers). A
  // missing required argument must still produce a well-formed request the GATEWAY can refuse,
  // never a crash or an `undefined` on the wire.
  test("findPrsNotTouching with no pathGlob sends an empty glob, pinned to the pr type", async () => {
    const { deps, calls } = recordingDeps({ status: "refused", reason: "invalid_glob" });
    const out = await spec("findPrsNotTouching").run(deps, {});
    expect(calls).toEqual([
      { method: "index.queryItems", params: { types: ["pr"], notTouching: "", limit: 20 } },
    ]);
    expect(firstText(out)).toContain("invalid_glob");
  });

  test("peekWhy with no ref sends an empty ref to agents.whyPeek", async () => {
    const { deps, calls } = recordingDeps({ summary: "no such ref" });
    const out = await spec("peekWhy").run(deps, {});
    expect(calls).toEqual([{ method: "agents.whyPeek", params: { ref: "" } }]);
    expect(out.isError).toBeUndefined();
    expect(firstText(out)).toContain("no such ref");
  });
});

/** Connect a real MCP client to `server` over an in-memory transport pair. */
function connectEditor(server: McpServer): Promise<Client> {
  return connectUpstreamClient(server, "editor");
}

describe("capture tool composition", () => {
  test.each([
    [
      {
        enabled: true,
        kinds: ["note"],
        pending: 0,
        maxPending: 100,
        maxPerHour: 30,
        refusedSinceStart: {},
      },
      true,
    ],
    [
      {
        enabled: false,
        kinds: [],
        pending: 0,
        maxPending: 100,
        maxPerHour: 30,
        refusedSinceStart: {},
        disabledReason: "config",
      },
      false,
    ],
  ])(
    "tools/list carries capture_note only when the sink is enabled (%#)",
    async (status, present) => {
      const client: IpcCallable = {
        call: async <T>(m: string): Promise<T> =>
          (m === "capture.status" ? status : { kind: "mcp" }) as T,
        disconnect: async () => {},
      };
      const deps: AdapterDeps = { getClient: async () => client };
      const editor = await connectEditor(await buildMcpServerForGateway(deps));
      const tools = (await editor.listTools()).tools;
      const names = tools.map((t) => t.name);
      expect(names.includes("capture_note")).toBe(present);
      expect(names).toContain("searchIndex");
      if (present) {
        expect(tools.find((t) => t.name === "capture_note")?.annotations?.readOnlyHint).toBe(false);
      }
    },
  );

  test("tools/list carries describe_actions, read-only, only while the act door is on (AD3a-2b)", async () => {
    for (const [actionEnabled, present] of [
      [true, true],
      [false, false],
    ] as const) {
      const client: IpcCallable = {
        call: async <T>(m: string): Promise<T> =>
          (m === "capture.status"
            ? { enabled: true, kinds: ["note", "action"], actionEnabled }
            : { kind: "mcp" }) as T,
        disconnect: async () => {},
      };
      const editor = await connectEditor(
        await buildMcpServerForGateway({ getClient: async () => client }),
      );
      const tools = (await editor.listTools()).tools;
      const found = tools.find((t) => t.name === "describe_actions");
      expect(found !== undefined, String(actionEnabled)).toBe(present);
      if (found !== undefined) {
        expect(found.annotations?.readOnlyHint).toBe(true);
        expect(found.outputSchema).toBeUndefined();
      }
    }
  });

  test("capture_note forwards the connected client's name as the label", async () => {
    const calls: Array<[string, unknown]> = [];
    const client: IpcCallable = {
      call: async <T>(m: string, p?: unknown): Promise<T> => {
        calls.push([m, p]);
        if (m === "capture.status") {
          return { enabled: true, kinds: ["note"] } as T;
        }
        if (m === "capture.submit") {
          return { id: "cap_9", state: "live" } as T;
        }
        return { kind: "mcp" } as T;
      },
      disconnect: async () => {},
    };
    const editor = await connectEditor(
      await buildMcpServerForGateway({ getClient: async () => client }),
    );
    const res = await editor.callTool({
      name: "capture_note",
      arguments: { title: "t", body: "b" },
    });
    expect(JSON.stringify(res)).toContain("Captured note cap_9");
    expect(calls.find(([m]) => m === "capture.submit")?.[1]).toEqual({
      kind: "note",
      payload: { title: "t", body: "b" },
      clientLabel: "editor",
    });
  });

  test("a server started with --agent labels a capture with that name, not the client's", async () => {
    const calls: Array<[string, unknown]> = [];
    const client: IpcCallable = {
      call: async <T>(m: string, p?: unknown): Promise<T> => {
        calls.push([m, p]);
        if (m === "capture.status") {
          return { enabled: true, kinds: ["note"] } as T;
        }
        if (m === "capture.submit") {
          return { id: "cap_9", state: "live" } as T;
        }
        return { kind: "mcp" } as T;
      },
      disconnect: async () => {},
    };
    const editor = await connectEditor(
      await buildMcpServerForGateway({ getClient: async () => client, agentKit: "claude-code" }),
    );
    await editor.callTool({ name: "capture_note", arguments: { title: "t", body: "b" } });
    expect(calls.find(([m]) => m === "capture.submit")?.[1]).toEqual({
      kind: "note",
      payload: { title: "t", body: "b" },
      clientLabel: "claude-code",
      labelSource: "kit",
    });
  });
});

describe("a registered tool reached through MCP tools/call", () => {
  test("runs with the arguments the schema validated, and returns projected rows", async () => {
    const { deps, calls } = recordingDeps([
      {
        name: "Fix login bug",
        service: "github",
        indexedType: "pr",
        score: 0.9,
        rawMeta: { state: "open", secret_token: "must-not-leak" },
      },
    ]);
    const editor = await connectEditor(buildMcpServer(deps));
    try {
      const res = await editor.callTool({
        name: "searchIndex",
        arguments: { query: "login", limit: 3, semantic: false },
      });
      expect(calls).toEqual([
        {
          method: "index.searchRanked",
          params: { name: "login", limit: 3, semantic: false, contextChunks: 0, envelope: true },
        },
      ]);
      expect(res.isError).toBeUndefined();
      expect(JSON.parse(firstText(res)) as unknown).toEqual([
        {
          name: "Fix login bug",
          service: "github",
          type: "pr",
          score: 0.9,
          meta: { state: "open" },
        },
      ]);
    } finally {
      await editor.close();
    }
  });

  test("refuses arguments the schema rejects before anything reaches the gateway", async () => {
    const { deps, calls } = recordingDeps([]);
    const editor = await connectEditor(buildMcpServer(deps));
    try {
      const res = await editor.callTool({ name: "searchIndex", arguments: { query: 42 } });
      expect(res.isError).toBe(true);
      expect(firstText(res)).toContain("Invalid arguments for tool searchIndex");
      expect(calls).toHaveLength(0);
    } finally {
      await editor.close();
    }
  });
});
