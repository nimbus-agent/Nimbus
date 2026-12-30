/**
 * session-labels-kind.test.ts
 *
 * I63, session titles and pins (Phase 8.5), end to end through the real IPC server: the connection's own
 * `session.declareKind` decides whether `session.setTitle` / `session.setPinned` are served. Driven over the
 * real transport (a unix socket on POSIX, a named pipe on Windows) by `LineClient`.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { SessionMemoryStore } from "../../memory/session-memory-store.ts";
import { createMockVault } from "../../vault/mock.ts";
import { LineClient, openSockets } from "../testing/server-connections.test-helpers.ts";
import type { IPCServer } from "../types.ts";
import { createIpcServer } from "./server.ts";

const servers: IPCServer[] = [];
const dbs: Database[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const sock of openSockets.splice(0)) sock.destroy();
  for (const server of servers.splice(0)) await server.stop();
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function listenPath(): string {
  if (platform() === "win32") return String.raw`\\.\pipe\nimbus-session-labels-` + randomUUID();
  const dir = mkdtempSync(join(tmpdir(), "nimbus-session-labels-"));
  dirs.push(dir);
  return join(dir, "s.sock");
}

async function boot(): Promise<{ path: string; store: SessionMemoryStore }> {
  const db = new Database(":memory:");
  dbs.push(db);
  runIndexedSchemaMigrations(db, 115);
  db.run(
    `INSERT INTO session_memory (session_id, chunk_text, vec_rowid, role, created_at)
     VALUES ('s1', 'hello', 0, 'user', 1)`,
  );
  const store = new SessionMemoryStore({ db, dims: 384, embedText: () => Promise.resolve(null) });
  const path = listenPath();
  const server = createIpcServer({
    listenPath: path,
    vault: createMockVault(),
    version: "0.0.0-test",
    sessionMemoryStore: store,
  });
  servers.push(server);
  await server.start();
  return { path, store };
}

async function rpc(
  client: LineClient,
  method: string,
  params: unknown,
): Promise<Record<string, unknown>> {
  const id = randomUUID();
  client.send({ jsonrpc: "2.0", id, method, params });
  return await client.next((m) => m["id"] === id);
}

describe("session.setTitle / session.setPinned through the real IPC server (I63)", () => {
  test("a socket that declared editor titles and pins a session, and session.list shows it", async () => {
    const { path } = await boot();
    const editor = await LineClient.connect(path);
    await rpc(editor, "session.declareKind", { kind: "editor" });
    expect(
      (await rpc(editor, "session.setTitle", { sessionId: "s1", title: "Fix login" }))["result"],
    ).toEqual({ ok: true, sessionId: "s1", title: "Fix login" });
    const pin = await rpc(editor, "session.setPinned", { sessionId: "s1", pinned: true });
    expect(pin["error"]).toBeUndefined();
    const list = (await rpc(editor, "session.list", {}))["result"] as {
      sessions: Array<Record<string, unknown>>;
    };
    expect(list.sessions[0]).toMatchObject({ sessionId: "s1", title: "Fix login", pinned: true });
  });

  test("an undeclared socket and one that declared mcp are refused with -32000 and nothing is written", async () => {
    const { path, store } = await boot();
    const undeclared = await LineClient.connect(path);
    const mcp = await LineClient.connect(path);
    await rpc(mcp, "session.declareKind", { kind: "mcp" });
    for (const client of [undeclared, mcp]) {
      const reply = await rpc(client, "session.setTitle", { sessionId: "s1", title: "x" });
      const error = reply["error"] as { code: number; message: string };
      expect(error.code).toBe(-32000);
      expect(error.message).toStartWith(
        client === mcp
          ? "ERR_MCP_FORBIDDEN_METHOD: "
          : "ERR_SESSION_FORBIDDEN_CLIENT: session.setTitle ",
      );
    }
    expect(store.listSessions()[0]).toMatchObject({ title: null, pinned: false });
  });
});
