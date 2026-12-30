/**
 * `security.scan` through the real IPC server: an editor (or CLI) connection that declared its kind
 * scans and receives its own `security.scanDone`; no other connection — another owner surface, an
 * outside agent, an undeclared socket — receives it; `mcp` and undeclared connections are refused.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";

import { CURRENT_SCHEMA_VERSION, LocalIndex } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { createMockVault } from "../../vault/mock.ts";
import { LineClient, openSockets } from "../testing/server-connections.test-helpers.ts";
import type { IPCServer } from "../types.ts";
import { createIpcServer } from "./server.ts";

const servers: IPCServer[] = [];
const dirs: string[] = [];
const dbs: Database[] = [];

afterEach(async () => {
  for (const sock of openSockets.splice(0)) sock.destroy();
  for (const server of servers.splice(0)) await server.stop();
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function boot(): Promise<string> {
  let path: string;
  if (platform() === "win32") path = String.raw`\\.\pipe\nimbus-scan-owner-` + randomUUID();
  else {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-scan-owner-"));
    dirs.push(dir);
    path = join(dir, "s.sock");
  }
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  dbs.push(db);
  const server = createIpcServer({
    listenPath: path,
    vault: createMockVault(),
    version: "0.0.0-test",
    localIndex: new LocalIndex(db),
  });
  servers.push(server);
  await server.start();
  return path;
}

async function rpc(client: LineClient, method: string, params: unknown) {
  const id = randomUUID();
  client.send({ jsonrpc: "2.0", id, method, params });
  return await client.next((m) => m["id"] === id);
}

async function connectAs(path: string, kind: string | undefined): Promise<LineClient> {
  const c = await LineClient.connect(path);
  if (kind !== undefined) await rpc(c, "session.declareKind", { kind });
  return c;
}

const isScanNote = (m: Record<string, unknown>) =>
  typeof m["method"] === "string" && m["method"].startsWith("security.scan");

test("an editor's scan result reaches that editor and no other connection", async () => {
  const path = await boot();
  const editor = await connectAs(path, "editor");
  const others = [
    await connectAs(path, "cli"),
    await connectAs(path, "editor"),
    await connectAs(path, "mcp"),
    await connectAs(path, undefined),
  ];
  const reply = await rpc(editor, "security.scan", {});
  const jobId = (reply["result"] as { jobId: string }).jobId;
  const done = await editor.next(
    (m) =>
      m["method"] === "security.scanDone" && (m["params"] as { jobId: string }).jobId === jobId,
  );
  expect((done["params"] as { items_scanned: number }).items_scanned).toBe(0);
  // A round trip on each other connection: a notification sent before it would have arrived first.
  for (const o of others) await rpc(o, "gateway.ping", {});
  for (const o of others) expect(o.seen(isScanNote)).toEqual([]);
});

test("an outside agent and an undeclared connection may neither scan nor cancel", async () => {
  const path = await boot();
  for (const kind of ["mcp", undefined]) {
    const c = await connectAs(path, kind);
    for (const [method, params] of [
      ["security.scan", {}],
      ["security.scanCancel", { jobId: "secscan_1_x" }],
    ] as const) {
      const r = await rpc(c, method, params);
      const err = r["error"] as { code: number; message: string };
      expect(err.code).toBe(-32000);
      expect(err.message).toStartWith(
        kind === "mcp" ? "ERR_MCP_FORBIDDEN_METHOD: " : "ERR_SECURITY_FORBIDDEN_CLIENT: ",
      );
    }
    await rpc(c, "gateway.ping", {});
    expect(c.seen(isScanNote)).toEqual([]);
  }
});

test("a cli connection cannot cancel a job it did not start", async () => {
  const path = await boot();
  const cli = await connectAs(path, "cli");
  const r = await rpc(cli, "security.scanCancel", { jobId: "secscan_1_someone-else" });
  expect(r["result"]).toEqual({ cancelled: false });
});

test("a connection that goes away has its scan cancelled", async () => {
  const path = await boot();
  const db = dbs[dbs.length - 1] as Database;
  for (let i = 0; i < 10_000; i++) {
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url,
         modified_at, author_id, metadata, synced_at, pinned)
       VALUES (?, 'filesystem', 'code_symbol', ?, 't', 'nothing', NULL, NULL, 1, NULL, '{}', 1, 0)`,
      [`filesystem:${String(i)}`, String(i)],
    );
  }
  const editor = await connectAs(path, "editor");
  const reply = await rpc(editor, "security.scan", {});
  expect((reply["result"] as { jobId: string }).jobId).toMatch(/^secscan/);
  editor.socket.destroy();
  const deadline = Date.now() + 10_000;
  let types: string[] = [];
  while (Date.now() < deadline) {
    types = (
      db
        .query("SELECT action_type FROM audit_log WHERE action_type LIKE 'security.scan_%'")
        .all() as { action_type: string }[]
    ).map((r) => r.action_type);
    if (types.length > 0) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  expect(types).toEqual(["security.scan_cancelled"]);
});
