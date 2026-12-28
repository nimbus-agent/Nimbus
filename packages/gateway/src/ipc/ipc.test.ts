import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";

import { LocalIndex } from "../index/local-index.ts";
import { MockVault } from "../vault/mock.ts";
import {
  encodeLine,
  IPC_MAX_LINE_BYTES,
  JsonRpcParseError,
  NdjsonLineReader,
  parseJsonRpcLine,
} from "./jsonrpc.ts";
import { type CreateIpcServerOptions, createIpcServer } from "./server/index.ts";
import {
  exchangeFirstNdjsonLine,
  jsonRpcNdjsonLine,
  rpcCall,
  testListenPath,
} from "./testing/ipc.test-helpers.ts";
import type { IPCServer } from "./types.ts";

describe("ipc jsonrpc", () => {
  test("parseJsonRpcLine accepts request with id", () => {
    const msg = parseJsonRpcLine('{"jsonrpc":"2.0","id":"1","method":"gateway.ping"}');
    expect(msg).toEqual({
      jsonrpc: "2.0",
      id: "1",
      method: "gateway.ping",
    });
  });

  test("parseJsonRpcLine accepts notification without id", () => {
    const msg = parseJsonRpcLine('{"jsonrpc":"2.0","method":"consent.request","params":{"x":1}}');
    expect(msg).toEqual({
      jsonrpc: "2.0",
      method: "consent.request",
      params: { x: 1 },
    });
  });

  test("NdjsonLineReader rejects line over 1MB", () => {
    const r = new NdjsonLineReader();
    const huge = `${"x".repeat(IPC_MAX_LINE_BYTES + 1)}\n`;
    expect(() => r.push(new TextEncoder().encode(huge))).toThrow(JsonRpcParseError);
  });

  test("encodeLine produces valid NDJSON", () => {
    const line = encodeLine({
      jsonrpc: "2.0",
      id: "a",
      result: { ok: true },
    });
    expect(line.endsWith("\n")).toBe(true);
    expect(JSON.parse(line.trim())).toEqual({
      jsonrpc: "2.0",
      id: "a",
      result: { ok: true },
    });
  });
});

type MemoryIndexServerOptions = {
  extras?: Omit<CreateIpcServerOptions, "listenPath" | "vault" | "localIndex" | "version">;
  prepare?: (ctx: { localIndex: LocalIndex; db: Database }) => void;
};

async function withMemoryLocalIndexServer<T>(
  fn: (ctx: {
    listenPath: string;
    localIndex: LocalIndex;
    db: Database;
    server: IPCServer;
  }) => Promise<T>,
  options?: MemoryIndexServerOptions,
): Promise<T> {
  const listenPath = testListenPath();
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const localIndex = new LocalIndex(db);
  options?.prepare?.({ localIndex, db });
  const server = createIpcServer({
    listenPath,
    vault: new MockVault(),
    version: "t",
    localIndex,
    dataDir: tmpdir(),
    configDir: tmpdir(),
    ...options?.extras,
  });
  await server.start();
  try {
    return await fn({ listenPath, localIndex, db, server });
  } finally {
    await server.stop();
  }
}

async function makeWorkflowRunCapture(workflowName: string): Promise<{
  readonly server: IPCServer;
  readonly listenPath: string;
  readonly getReceived: () => unknown;
}> {
  const listenPath = testListenPath();
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const localIndex = new LocalIndex(db);
  const now = Date.now();
  db.run(
    `INSERT INTO workflow (id, name, description, steps_json, created_at, updated_at)
     VALUES (?, ?, NULL, ?, ?, ?)`,
    [randomUUID(), workflowName, JSON.stringify([{ run: "a" }]), now, now],
  );
  const server = createIpcServer({
    listenPath,
    vault: new MockVault(),
    version: "t",
    localIndex,
    dataDir: tmpdir(),
    configDir: tmpdir(),
  });
  let received: unknown = null;
  server.setWorkflowRunHandler(async (ctx) => {
    received = ctx;
    return { runId: "abc", status: "done", dryRun: ctx.dryRun, stepResults: [] };
  });
  await server.start();
  return { server, listenPath, getReceived: () => received };
}

async function rpcPing(listenPath: string): Promise<string> {
  return exchangeFirstNdjsonLine(listenPath, jsonRpcNdjsonLine("gateway.ping", 1));
}

describe("ipc server integration", () => {
  test("people.search over IPC", async () => {
    await withMemoryLocalIndexServer(async ({ listenPath, db }) => {
      db.run(
        `INSERT INTO person (id, display_name, canonical_email, github_login, gitlab_login, slack_handle, linear_member_id, jira_account_id, notion_user_id, linked, metadata)
         VALUES (?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, 1, '{}')`,
        ["p-test-1", "Ada Lovelace", "ada@example.com"],
      );
      const line = await rpcCall(listenPath, "people.search", { query: "ada", limit: 10 });
      const res = JSON.parse(line) as { result?: Array<{ id: string; canonicalEmail?: string }> };
      expect(res.result).toHaveLength(1);
      expect(res.result?.[0]?.id).toBe("p-test-1");
    });
  });

  test("connector.listStatus over IPC", async () => {
    await withMemoryLocalIndexServer(
      async ({ listenPath }) => {
        const line = await rpcCall(listenPath, "connector.listStatus", {});
        const res = JSON.parse(line) as { result?: Array<{ serviceId: string }> };
        expect(res.result).toHaveLength(1);
        expect(res.result?.[0]?.serviceId).toBe("google_drive");
      },
      {
        prepare: ({ localIndex }) => {
          localIndex.ensureConnectorSchedulerRegistration("google_drive", 30_000, Date.now());
        },
        extras: { openUrl: async () => {} },
      },
    );
  });

  test("gateway.ping over IPC transport", async () => {
    const listenPath = testListenPath();
    const server = createIpcServer({
      listenPath,
      vault: new MockVault(),
      version: "test-0",
      startedAtMs: Date.now() - 10_000,
    });
    await server.start();
    try {
      const line = await rpcPing(listenPath);
      const res = JSON.parse(line) as { result?: { version: string; uptime: number } };
      expect(res.result?.version).toBe("test-0");
      expect(typeof res.result?.uptime).toBe("number");
    } finally {
      await server.stop();
    }
  });

  test("gateway.ping with includeDrift returns drift.lines", async () => {
    await withMemoryLocalIndexServer(async ({ listenPath, db }) => {
      const line = await rpcCall(listenPath, "gateway.ping", { includeDrift: true });
      const res = JSON.parse(line) as { result?: { drift?: { lines: string[] } } };
      expect(Array.isArray(res.result?.drift?.lines)).toBe(true);
      expect(res.result?.drift?.lines?.some((l) => l.includes("Lambda"))).toBe(true);

      const t = Date.now();
      db.run(
        `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url, modified_at, author_id, metadata, synced_at, pinned)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          "iac:drift_baseline",
          "iac",
          "sync_heartbeat",
          "drift_baseline",
          "hb",
          "x",
          null,
          null,
          t,
          null,
          JSON.stringify({ awsLambdaIndexedCount: 0, tick: 1 }),
          t,
          0,
        ],
      );
      const line2 = await rpcCall(listenPath, "gateway.ping", { includeDrift: true });
      const res2 = JSON.parse(line2) as { result?: { drift?: { lines: string[] } } };
      expect(res2.result?.drift?.lines?.some((l) => l.includes("IaC heartbeat"))).toBe(true);
    });
  });

  test("agent.invoke uses registered handler", async () => {
    const listenPath = testListenPath();
    const server = createIpcServer({
      listenPath,
      vault: new MockVault(),
      version: "t",
    });
    server.setAgentInvokeHandler(async () => ({ reply: "from-handler" }));
    await server.start();
    try {
      const req = `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "agent.invoke",
        params: { input: "hi", stream: false },
      })}\n`;
      const line = await exchangeFirstNdjsonLine(listenPath, req);
      const res = JSON.parse(line) as { result?: { reply?: string } };
      expect(res.result?.reply).toBe("from-handler");
    } finally {
      await server.stop();
    }
  });

  test("workflow.run uses registered handler", async () => {
    const listenPath = testListenPath();
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const localIndex = new LocalIndex(db);
    const now = Date.now();
    db.run(
      `INSERT INTO workflow (id, name, description, steps_json, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, ?)`,
      [randomUUID(), "demo", JSON.stringify([{ run: "a" }]), now, now],
    );

    const server = createIpcServer({
      listenPath,
      vault: new MockVault(),
      version: "t",
      localIndex,
      dataDir: tmpdir(),
      configDir: tmpdir(),
    });
    server.setWorkflowRunHandler(async (ctx) => ({
      runId: "run-test",
      status: "done",
      dryRun: ctx.dryRun,
      stepResults: [{ label: "step-1", status: "preview", output: ctx.workflowName }],
    }));
    await server.start();
    try {
      const line = await rpcCall(listenPath, "workflow.run", {
        name: "demo",
        dryRun: true,
        stream: false,
      });
      const res = JSON.parse(line) as {
        result?: { runId?: string; dryRun?: boolean; stepResults?: unknown[] };
      };
      expect(res.result?.dryRun).toBe(true);
      expect(res.result?.runId).toBe("run-test");
      expect(Array.isArray(res.result?.stepResults)).toBe(true);
    } finally {
      await server.stop();
    }
  });

  test("workflow.run forwards paramsOverride to the registered handler", async () => {
    const { server, listenPath, getReceived } = await makeWorkflowRunCapture("wf1");
    try {
      const line = await rpcCall(listenPath, "workflow.run", {
        name: "wf1",
        dryRun: false,
        paramsOverride: { "step-1": { greeting: "hello" } },
      });
      const parsed = JSON.parse(line) as { result: unknown };
      expect(parsed.result).toBeDefined();
      expect(getReceived()).toMatchObject({
        workflowName: "wf1",
        dryRun: false,
        paramsOverride: { "step-1": { greeting: "hello" } },
      });
    } finally {
      await server.stop();
    }
  });

  test("workflow.run omits paramsOverride when not provided", async () => {
    const { server, listenPath, getReceived } = await makeWorkflowRunCapture("wf1");
    try {
      await rpcCall(listenPath, "workflow.run", { name: "wf1", dryRun: false });
      expect((getReceived() as { paramsOverride?: unknown }).paramsOverride).toBeUndefined();
    } finally {
      await server.stop();
    }
  });
});
