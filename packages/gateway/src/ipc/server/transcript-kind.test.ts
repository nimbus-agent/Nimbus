/**
 * transcript-kind.test.ts
 *
 * I63: `engine.getSessionTranscript` returns a session's chat text, so it is served only to the
 * owner's read kinds (`cli`, `ui`, `editor`). End to end through the real IPC server: a declared
 * owner kind is served the turns; an undeclared connection and a declared non-owner kind are
 * refused with `-32000 ERR_TRANSCRIPT_FORBIDDEN_CLIENT` before any query.
 *
 * Driven over the real transport (a unix socket on POSIX, a named pipe on Windows) by `LineClient`.
 */

import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { openSeededInMemoryDb } from "../../../test/helpers/migrated-db-seed.ts";
import { CURRENT_SCHEMA_VERSION, LocalIndex } from "../../index/local-index.ts";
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
  if (platform() === "win32") return String.raw`\\.\pipe\nimbus-transcript-kind-` + randomUUID();
  const dir = mkdtempSync(join(tmpdir(), "nimbus-transcript-kind-"));
  dirs.push(dir);
  return join(dir, "s.sock");
}

const SESSION = "sess-transcript";
const SECRET_TURN = "my private question about the merger";

type Booted = { path: string; db: Database };

async function boot(): Promise<Booted> {
  const db = openSeededInMemoryDb(CURRENT_SCHEMA_VERSION);
  dbs.push(db);
  const localIndex = new LocalIndex(db);
  // Saved the way `runAsk` saves a turn: in `session_memory`, which the transcript is read from.
  await new SessionMemoryStore({ db, dims: 384, embedText: async () => null }).append({
    sessionId: SESSION,
    role: "user",
    text: SECRET_TURN,
    createdAt: 10,
  });
  const path = listenPath();
  const server = createIpcServer({
    listenPath: path,
    vault: createMockVault(),
    version: "0.0.0-test",
    localIndex,
  });
  servers.push(server);
  await server.start();
  return { path, db };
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

async function declared(path: string, kind: string): Promise<LineClient> {
  const client = await LineClient.connect(path);
  expect((await rpc(client, "session.declareKind", { kind }))["result"]).toEqual({ kind });
  return client;
}

function read(client: LineClient): Promise<Record<string, unknown>> {
  return rpc(client, "engine.getSessionTranscript", { sessionId: SESSION });
}

/** The reply is `-32000 ERR_TRANSCRIPT_FORBIDDEN_CLIENT`, and carries no turn. */
function expectRefused(reply: Record<string, unknown>): void {
  const error = reply["error"] as { code: number; message: string } | undefined;
  expect(error?.code).toBe(-32000);
  expect(error?.message.startsWith("ERR_TRANSCRIPT_FORBIDDEN_CLIENT: ")).toBe(true);
  expect(reply["result"]).toBeUndefined();
  expect(JSON.stringify(reply)).not.toContain(SECRET_TURN);
}

describe("I63: engine.getSessionTranscript through the real IPC server", () => {
  test("each owner read kind is served the session's turns", async () => {
    const { path } = await boot();
    for (const kind of ["cli", "ui", "editor"]) {
      const reply = await read(await declared(path, kind));
      expect(reply["error"]).toBeUndefined();
      expect(reply["result"]).toMatchObject({
        sessionId: SESSION,
        turns: [{ role: "user", text: SECRET_TURN }],
      });
    }
  });

  test("an undeclared socket and a declared mcp socket are refused before any query", async () => {
    const { path, db } = await boot();
    const query = spyOn(db, "query");
    const prepare = spyOn(db, "prepare");
    expectRefused(await read(await LineClient.connect(path)));
    const mcp = await read(await declared(path, "mcp"));
    expect(JSON.stringify(mcp["error"])).toContain("ERR_MCP_FORBIDDEN_METHOD");
    expect(JSON.stringify(mcp)).not.toContain(SECRET_TURN);
    expect(query).toHaveBeenCalledTimes(0);
    expect(prepare).toHaveBeenCalledTimes(0);
  });

  test("invalid params from an undeclared socket are refused for the kind, not the params", async () => {
    const { path } = await boot();
    expectRefused(await rpc(await LineClient.connect(path), "engine.getSessionTranscript", {}));
  });

  test("declaring after a refusal serves the same connection", async () => {
    const { path } = await boot();
    const client = await LineClient.connect(path);
    expectRefused(await read(client));
    expect((await rpc(client, "session.declareKind", { kind: "editor" }))["result"]).toEqual({
      kind: "editor",
    });
    expect((await read(client))["error"]).toBeUndefined();
  });

  test("a declared owner without a local index gets -32603, after the kind check", async () => {
    const path = listenPath();
    const server = createIpcServer({ listenPath: path, vault: createMockVault(), version: "0" });
    servers.push(server);
    await server.start();
    const reply = await read(await declared(path, "cli"));
    const error = reply["error"] as { code: number; message: string } | undefined;
    expect(error?.code).toBe(-32603);
    expect(error?.message).toContain("local index");
  });
});
