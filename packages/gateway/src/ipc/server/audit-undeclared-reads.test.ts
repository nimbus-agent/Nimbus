/**
 * audit-undeclared-reads.test.ts
 *
 * I63, step 1 of the gate on the payload-bearing `audit.*` reads, end to end through the real IPC
 * server: the connection's declared kind decides, an undeclared connection is still served and the
 * server logs one deprecation warning per connection per method (captured through
 * `auditDeprecationWarn`), and a declared non-owner kind is refused before any query.
 *
 * Driven over the real transport (a unix socket on POSIX, a named pipe on Windows) by `LineClient`.
 */

import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { openSeededInMemoryDb } from "../../../test/helpers/migrated-db-seed.ts";
import { CURRENT_SCHEMA_VERSION, LocalIndex } from "../../index/local-index.ts";
import { createMockVault } from "../../vault/mock.ts";
import { LineClient, openSockets } from "../testing/server-connections.test-helpers.ts";
import type { IPCServer } from "../types.ts";
import { createIpcServer } from "./server.ts";
import { UNDECLARED_AUDIT_READ_WARNING } from "./undeclared-audit-reads.ts";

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

type Booted = { path: string; db: Database; warned: Array<[string, string]> };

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
  const warned: Array<[string, string]> = [];
  const path = listenPath();
  const server = createIpcServer({
    listenPath: path,
    vault: createMockVault(),
    version: "0.0.0-test",
    localIndex,
    auditDeprecationWarn: (method, line) => warned.push([method, line]),
  });
  servers.push(server);
  await server.start();
  return { path, db, warned };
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

function rowsOf(reply: Record<string, unknown>): Array<{ actionType: string }> {
  expect(reply["error"]).toBeUndefined();
  return reply["result"] as Array<{ actionType: string }>;
}

describe("I63 step 1: audit.list through the real IPC server", () => {
  test("a socket that declared cli is served and nothing is warned", async () => {
    const { path, warned } = await boot();
    const cli = await declared(path, "cli");
    const rows = rowsOf(await rpc(cli, "audit.list", { limit: 10 }));
    expect(rows.map((r) => r.actionType)).toEqual(["file.write"]);
    expect(warned).toEqual([]);
  });

  test("a socket that declared mcp is refused with -32000 before any query, and nothing is warned", async () => {
    const { path, db, warned } = await boot();
    const mcp = await declared(path, "mcp");
    const query = spyOn(db, "query");
    const prepare = spyOn(db, "prepare");
    const reply = await rpc(mcp, "audit.list", { limit: 10 });
    const error = reply["error"] as { code: number; message: string };
    expect(error.code).toBe(-32000);
    expect(error.message).toMatch(/^ERR_AUDIT_FORBIDDEN_CLIENT: audit\.list /);
    expect(reply["result"]).toBeUndefined();
    expect(query).toHaveBeenCalledTimes(0);
    expect(prepare).toHaveBeenCalledTimes(0);
    expect(warned).toEqual([]);
  });

  test("an undeclared socket is served and warned exactly once, with the fixed string", async () => {
    const { path, warned } = await boot();
    const undeclared = await LineClient.connect(path);
    const rows = rowsOf(await rpc(undeclared, "audit.list", { limit: 10 }));
    expect(rows.map((r) => r.actionType)).toEqual(["file.write"]);
    expect(warned).toEqual([["audit.list", UNDECLARED_AUDIT_READ_WARNING("audit.list")]]);
    // The line names the method and nothing else: no param value, no row content.
    expect(warned[0]?.[1]).not.toContain("notes.md");
    expect(warned[0]?.[1]).not.toContain("10");
  });

  test("a second audit.list from the same undeclared socket is served and not warned again", async () => {
    const { path, warned } = await boot();
    const undeclared = await LineClient.connect(path);
    rowsOf(await rpc(undeclared, "audit.list", { limit: 10 }));
    rowsOf(await rpc(undeclared, "audit.list", { limit: 5 }));
    expect(warned.map(([m]) => m)).toEqual(["audit.list"]);
  });

  test("another undeclared socket is warned once of its own, and the same socket is warned once for audit.toolCalls", async () => {
    const { path, warned } = await boot();
    const first = await LineClient.connect(path);
    const second = await LineClient.connect(path);
    rowsOf(await rpc(first, "audit.list", { limit: 10 }));
    rowsOf(await rpc(second, "audit.list", { limit: 10 }));
    rowsOf(await rpc(second, "audit.list", { limit: 10 }));
    const calls = await rpc(first, "audit.toolCalls", {});
    expect(calls["error"]).toBeUndefined();
    expect(calls["result"]).toMatchObject({ toolCalls: [] });
    await rpc(first, "audit.toolCalls", {});
    expect(warned).toEqual([
      ["audit.list", UNDECLARED_AUDIT_READ_WARNING("audit.list")],
      ["audit.list", UNDECLARED_AUDIT_READ_WARNING("audit.list")],
      ["audit.toolCalls", UNDECLARED_AUDIT_READ_WARNING("audit.toolCalls")],
    ]);
  });

  test("a note for a connection that is no longer a live session is a no-op (source pin)", () => {
    // A request in flight when its socket closes can reach `note()` after `forget()`; without the
    // liveness check it would re-create a Set for a dead clientId and the tracker would leak.
    const src = readFileSync(new URL("./server.ts", import.meta.url), "utf8");
    expect(src).toMatch(
      /noteUndeclaredAuditRead:[^\n]*\n\s*sessions\.has\(clientId\) \? undeclaredAuditReads\.note\(clientId, method\) : undefined/,
    );
  });
});
