/** The shipped stdio entry point, `runMcpServerStdio`, over the process's own stdio. */

import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import {
  createDeps,
  INDEX_TOOL_SPECS,
  type IpcCallable,
  runMcpServerStdio,
  TOOL_SPECS,
} from "./adapter.ts";
import { captureStderr, envFor, firstText } from "./testing/adapter.test-helpers.ts";

function sortedNames(specs: readonly { name: string }[]): string[] {
  return specs.map((s) => s.name).sort((a, b) => a.localeCompare(b));
}

// ---- runMcpServerStdio: the shipped entry point, over the process's own stdio ----

interface SwappedStdio {
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
}

type StdioKey = "stdin" | "stdout";

/**
 * Run `fn` with `process.stdin`/`process.stdout` replaced by in-memory streams, returning them.
 *
 * `runMcpServerStdio` serves on the PROCESS streams, which it reads once, when the server starts
 * — so this swap is the only way to drive the shipped entry point in-process without it reading
 * the test runner's stdin or writing protocol frames into the runner's output. The window is
 * exactly the call: the server keeps its own references once it is serving, and both descriptors
 * are restored in `finally` even when the call throws.
 */
async function withSwappedStdio(fn: () => Promise<void>): Promise<SwappedStdio> {
  const io: SwappedStdio = { stdin: new PassThrough(), stdout: new PassThrough() };
  const saved: Record<StdioKey, PropertyDescriptor | undefined> = {
    stdin: Object.getOwnPropertyDescriptor(process, "stdin"),
    stdout: Object.getOwnPropertyDescriptor(process, "stdout"),
  };
  const restore = (key: StdioKey): void => {
    const descriptor = saved[key];
    if (descriptor === undefined) {
      Reflect.deleteProperty(process, key);
    } else {
      Object.defineProperty(process, key, descriptor);
    }
  };
  for (const key of ["stdin", "stdout"] as const) {
    Object.defineProperty(process, key, {
      configurable: true,
      enumerable: true,
      writable: true,
      value: io[key],
    });
  }
  try {
    await fn();
  } finally {
    restore("stdin");
    restore("stdout");
  }
  return io;
}

/**
 * The editor's end of a stdio MCP session: it writes what the server reads on stdin and reads what
 * the server writes on stdout, using the SDK's own newline-delimited JSON-RPC framing.
 */
class EditorStdioTransport implements Transport {
  onmessage?: NonNullable<Transport["onmessage"]>;
  onclose?: NonNullable<Transport["onclose"]>;
  onerror?: NonNullable<Transport["onerror"]>;
  private readonly buffer = new ReadBuffer();
  private readonly toServer: PassThrough;
  private readonly fromServer: PassThrough;
  private readonly onData = (chunk: Buffer): void => {
    this.buffer.append(chunk);
    for (let m = this.buffer.readMessage(); m !== null; m = this.buffer.readMessage()) {
      this.onmessage?.(m);
    }
  };

  constructor(io: SwappedStdio) {
    this.toServer = io.stdin;
    this.fromServer = io.stdout;
  }

  start(): Promise<void> {
    this.fromServer.on("data", this.onData);
    return Promise.resolve();
  }

  send(message: JSONRPCMessage): Promise<void> {
    this.toServer.write(serializeMessage(message));
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.fromServer.off("data", this.onData);
    this.onclose?.();
    return Promise.resolve();
  }
}

async function connectOverStdio(io: SwappedStdio): Promise<Client> {
  const editor = new Client({ name: "editor", version: "0" });
  await editor.connect(new EditorStdioTransport(io));
  return editor;
}

describe("runMcpServerStdio", () => {
  test("serves every tool over the process's stdio, and a call round-trips through the framing", async () => {
    const gatewayCalls: string[] = [];
    const raw: IpcCallable = {
      call: <T>(method: string): Promise<T> => {
        gatewayCalls.push(method);
        const rows = [{ serviceId: "github", healthState: "healthy" }];
        return Promise.resolve((method === "connector.listStatus" ? rows : {}) as T);
      },
      disconnect: () => Promise.resolve(),
    };
    const io = await withSwappedStdio(() => runMcpServerStdio(createDeps(envFor(raw))));
    // Bound to the swapped streams, and silent until the editor speaks: stdout is the protocol
    // channel, so a stray write here would corrupt the session.
    expect(process.stdout).not.toBe(io.stdout);
    expect(io.stdout.readableLength).toBe(0);

    const editor = await connectOverStdio(io);
    try {
      const { tools } = await editor.listTools();
      expect(sortedNames(tools)).toEqual(sortedNames(TOOL_SPECS));
      const res = await editor.callTool({ name: "getConnectorStatus", arguments: {} });
      expect(res.isError).toBeUndefined();
      expect(firstText(res)).toContain('"healthState": "healthy"');
      // capture.status is the sink probe: a write tool is offered only on the gateway's say-so.
      expect(gatewayCalls).toEqual([
        "session.declareKind",
        "capture.status",
        "connector.listStatus",
      ]);
    } finally {
      await editor.close();
    }
  });

  test("against a gateway without session.declareKind it registers only the index tools", async () => {
    // The fail-closed property at the REAL entry point: if this function ever built the server
    // without the capability probe, the agent tools would be served unrecorded.
    const raw: IpcCallable = {
      call: <T>(method: string): Promise<T> =>
        method === "session.declareKind"
          ? Promise.reject(new Error("Method not found"))
          : Promise.resolve({} as T),
      disconnect: () => Promise.resolve(),
    };
    const { result: io, stderr } = await captureStderr(() =>
      withSwappedStdio(() => runMcpServerStdio(createDeps(envFor(raw)))),
    );
    // The upgrade warning went to stderr — never onto the protocol channel.
    expect(stderr).toContain("agent tools are DISABLED");
    expect(io.stdout.readableLength).toBe(0);

    const editor = await connectOverStdio(io);
    try {
      const { tools } = await editor.listTools();
      expect(sortedNames(tools)).toEqual(sortedNames(INDEX_TOOL_SPECS));
      // Not registered at all, as opposed to registered-but-refusing.
      await expect(
        editor.callTool({ name: "peekWhy", arguments: { ref: "src/a.ts" } }),
      ).rejects.toThrow("Unknown tool: peekWhy");
    } finally {
      await editor.close();
    }
  });
});
