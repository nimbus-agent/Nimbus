/**
 * audit-undeclared-reads.test.ts
 *
 * I63, step 2 of the gate on the payload-bearing `audit.*` reads, end to end through the real IPC
 * server: the connection's declared kind decides. A connection that declared an owner read kind is
 * served; an undeclared connection and a declared non-owner kind are refused with
 * `-32000 ERR_AUDIT_FORBIDDEN_CLIENT` before any query.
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
  if (platform() === "win32") return String.raw`\\.\pipe\nimbus-audit-undeclared-` + randomUUID();
  const dir = mkdtempSync(join(tmpdir(), "nimbus-audit-undecl-"));
  dirs.push(dir);
  return join(dir, "s.sock");
}

type Booted = { path: string; db: Database };

async function boot(): Promise<Booted> {
  const db = openSeededInMemoryDb(CURRENT_SCHEMA_VERSION);
  dbs.push(db);
  const localIndex = new LocalIndex(db);
  localIndex.recordAudit({
    actionType: "file.write",
    hitlStatus: "approved",
    actionJson: JSON.stringify({ path: "/notes.md" }),
    timestamp: 10,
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

/** One request on `client`, answered with its whole JSON-RPC envelope. */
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

/** The reply is `-32000 ERR_AUDIT_FORBIDDEN_CLIENT` for `method`, and carries no row. */
function expectRefused(reply: Record<string, unknown>, method: string): void {
  const error = reply["error"] as { code: number; message: string } | undefined;
  expect(error?.code).toBe(-32000);
  expect(error?.message.startsWith(`ERR_AUDIT_FORBIDDEN_CLIENT: ${method} `)).toBe(true);
  expect(reply["result"]).toBeUndefined();
  expect(JSON.stringify(reply)).not.toContain("notes.md");
}

describe("I63 step 2: the payload-bearing audit reads through the real IPC server", () => {
  test("a socket that declared cli is served audit.list", async () => {
    const { path } = await boot();
    const cli = await declared(path, "cli");
    const reply = await rpc(cli, "audit.list", { limit: 10 });
    expect(reply["error"]).toBeUndefined();
    const rows = reply["result"] as Array<{ actionType: string }>;
    expect(rows.map((r) => r.actionType)).toEqual(["file.write"]);
  });

  test("a socket that declared editor is served audit.toolCalls", async () => {
    const { path } = await boot();
    const editor = await declared(path, "editor");
    const reply = await rpc(editor, "audit.toolCalls", {});
    expect(reply["error"]).toBeUndefined();
    expect(reply["result"]).toMatchObject({ toolCalls: [] });
  });

  test("an undeclared socket is refused all four reads before any query", async () => {
    const { path, db } = await boot();
    const undeclared = await LineClient.connect(path);
    const query = spyOn(db, "query");
    const prepare = spyOn(db, "prepare");
    for (const [method, params] of [
      ["audit.list", { limit: 10 }],
      ["audit.export", {}],
      ["audit.exportAll", {}],
      ["audit.toolCalls", {}],
    ] as const) {
      expectRefused(await rpc(undeclared, method, params), method);
    }
    expect(query).toHaveBeenCalledTimes(0);
    expect(prepare).toHaveBeenCalledTimes(0);
  });

  test("a socket that declared mcp is refused audit.list before any query", async () => {
    const { path, db } = await boot();
    const mcp = await declared(path, "mcp");
    const query = spyOn(db, "query");
    const prepare = spyOn(db, "prepare");
    const reply = await rpc(mcp, "audit.list", { limit: 10 });
    expect(JSON.stringify(reply["error"])).toContain("ERR_MCP_FORBIDDEN_METHOD");
    expect(JSON.stringify(reply)).not.toContain("notes.md");
    expect(query).toHaveBeenCalledTimes(0);
    expect(prepare).toHaveBeenCalledTimes(0);
  });

  test("declaring after a refusal serves the same connection", async () => {
    const { path } = await boot();
    const client = await LineClient.connect(path);
    expectRefused(await rpc(client, "audit.list", { limit: 10 }), "audit.list");
    expect((await rpc(client, "session.declareKind", { kind: "editor" }))["result"]).toEqual({
      kind: "editor",
    });
    const reply = await rpc(client, "audit.list", { limit: 10 });
    expect(reply["error"]).toBeUndefined();
  });
});
