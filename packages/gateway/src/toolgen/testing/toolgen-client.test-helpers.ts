import { Database } from "bun:sqlite";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { ToolgenBroker } from "../toolgen-broker.ts";
import type { ToolgenEnvelope } from "../toolgen-types.ts";

export const envelope: ToolgenEnvelope = {
  sessionId: "s1",
  scriptPath: "/opt/nimbus/toolgen/tg_a/index.ts",
  approvedAt: 1,
  artifact: {
    toolId: "tg_a",
    toolName: "t",
    description: "d",
    body: "b",
    approvedHosts: [],
    credentialHosts: [],
    manifest: {
      id: "toolgen.tg_a",
      version: "0.0.0",
      permissions: { network: [], filesystem: { read: ["/opt/nimbus/toolgen/tg_a"], write: [] } },
      updateChannel: "stable",
    },
    inputSchema: { type: "object", properties: {} },
  },
};

/** A broker that must never actually be called in a test whose script body makes no fetch. */
export function unreachableBroker(): ToolgenBroker {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  return new ToolgenBroker({
    db,
    now: () => 1,
    maxRequestsPerTool: 0,
    requestTimeoutMs: 1_000,
    resolveHost: async () => {
      throw new Error("unreachableBroker: resolveHost must not be called by this test");
    },
    readCredential: async () => null,
    approvedHostsFor: () => [],
    credentialHostsFor: () => [],
    doFetch: async () => {
      throw new Error("unreachableBroker: doFetch must not be called by this test");
    },
  });
}

export interface FakeSubprocess {
  readonly sub: unknown;
  readonly signals: unknown[];
  readonly stdinLines: string[];
}

/**
 * A stand-in for a `Bun.spawn` subprocess with piped stdin/stdout: every complete stdin line is
 * handed to `answer`, whose return value (if any) is written back on stdout as one JSON line.
 * `kill` ends the process.
 */
export function fakeSubprocess(answer: (msg: Record<string, unknown>) => unknown): FakeSubprocess {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stdout = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  let markExited: (code: number) => void = () => {};
  const exited = new Promise<number>((resolve) => {
    markExited = resolve;
  });
  const signals: unknown[] = [];
  const stdinLines: string[] = [];
  let partial = "";
  const stdin = {
    write: (s: string): number => {
      partial += s;
      for (let nl = partial.indexOf("\n"); nl >= 0; nl = partial.indexOf("\n")) {
        const line = partial.slice(0, nl);
        partial = partial.slice(nl + 1);
        stdinLines.push(line);
        const reply = answer(JSON.parse(line) as Record<string, unknown>);
        if (reply !== undefined) {
          controller?.enqueue(new TextEncoder().encode(`${JSON.stringify(reply)}\n`));
        }
      }
      return s.length;
    },
    flush: (): void => {},
  };
  const sub = {
    stdin,
    stdout,
    exited,
    kill: (signal?: unknown) => {
      signals.push(signal);
      markExited(143);
      controller?.close();
    },
  };
  return { sub, signals, stdinLines };
}
