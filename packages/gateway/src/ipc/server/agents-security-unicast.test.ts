/**
 * `agents.security`, `agents.posture` and `agents.securityIncident` through the real IPC server: the ready and error notifications reach only the
 * session that asked, never every connection.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";

import { wiz } from "../../agents/_lib/__fixtures__/posture-seed.ts";
import { snyk } from "../../agents/_lib/__fixtures__/security-seed.ts";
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

async function boot(): Promise<{ path: string; db: Database }> {
  let path: string;
  if (platform() === "win32") path = String.raw`\\.\pipe\nimbus-sec-unicast-` + randomUUID();
  else {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-sec-unicast-"));
    dirs.push(dir);
    path = join(dir, "s.sock");
  }
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  snyk(db, { id: "1" });
  wiz(db, "2", { type: "THREAT_DETECTION", resource_service: "pay" });
  dbs.push(db);
  const server = createIpcServer({
    listenPath: path,
    vault: createMockVault(),
    version: "0.0.0-test",
    localIndex: new LocalIndex(db),
  });
  servers.push(server);
  await server.start();
  return { path, db };
}

async function rpc(client: LineClient, method: string, params: unknown) {
  const id = randomUUID();
  client.send({ jsonrpc: "2.0", id, method, params });
  return await client.next((m) => m["id"] === id);
}

describe.each<[string, Record<string, unknown>]>([
  ["security", {}],
  ["posture", {}],
  ["securityIncident", { id: "wiz:2" }],
])("agents.%s notifications are unicast", (agent, params) => {
  const isReady = (m: Record<string, unknown>) => m["method"] === `${agent}.briefReady`;
  const isError = (m: Record<string, unknown>) => m["method"] === `${agent}.briefError`;

  test("only the calling session receives the brief, with its sessionId", async () => {
    const { path } = await boot();
    const caller = await LineClient.connect(path);
    const other = await LineClient.connect(path);
    await rpc(caller, "session.declareKind", { kind: "cli" });
    await rpc(other, "session.declareKind", { kind: "ui" });

    const reply = await rpc(caller, `agents.${agent}`, params);
    const sessionId = (reply["result"] as { sessionId: string }).sessionId;
    const ready = await caller.next(isReady);
    expect((ready["params"] as { sessionId: string }).sessionId).toBe(sessionId);

    // A round trip on the other session after the brief: anything sent to it would have arrived first.
    await rpc(other, "session.declareKind", { kind: "ui" });
    expect(other.seen(isReady)).toEqual([]);
  });

  test("a brief that fails while it is built reports its error to the calling session only", async () => {
    const { path, db } = await boot();
    const caller = await LineClient.connect(path);
    const other = await LineClient.connect(path);
    await rpc(caller, "session.declareKind", { kind: "cli" });
    await rpc(other, "session.declareKind", { kind: "ui" });
    // The scope resolves (the whole index), so the call is accepted; reading the findings then fails.
    db.run("DROP TABLE security_finding_advisory");
    db.run("DROP TABLE security_finding");

    const reply = await rpc(caller, `agents.${agent}`, params);
    const sessionId = (reply["result"] as { sessionId: string }).sessionId;
    const err = await caller.next(isError);
    expect((err["params"] as { sessionId: string }).sessionId).toBe(sessionId);

    await rpc(other, "session.declareKind", { kind: "ui" });
    expect(other.seen(isError)).toEqual([]);
    expect(other.seen(isReady)).toEqual([]);
  });
});
