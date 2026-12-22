/**
 * The share consent wiring over the real IPC server (I27, owner ruling 2026-12-21): a share request
 * reaches only the connection that raised it; a request with no origin (a forward) reaches `cli`
 * connections only; an editor answers only its own request; and a creator that goes away mid-approval
 * leaves nothing stored and nothing to answer.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";

import { LocalIndex } from "../../index/local-index.ts";
import { createIpcServer } from "../../ipc/server/server.ts";
import { LineClient, openSockets } from "../../ipc/testing/server-connections.test-helpers.ts";
import type { IPCServer } from "../../ipc/types.ts";
import { ShareConsentBroker } from "../../share/share-consent-broker.ts";
import { createMockVault } from "../../vault/mock.ts";
import {
  bindShareConsentSend,
  forwardShareApproval,
  shareApprovalDeps,
} from "./share-consent-wiring.ts";

const servers: IPCServer[] = [];
const dirs: string[] = [];
const dbs: Database[] = [];

afterEach(async () => {
  for (const sock of openSockets.splice(0)) sock.destroy();
  for (const server of servers.splice(0)) await server.stop();
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function boot(): Promise<{ path: string; db: Database; broker: ShareConsentBroker }> {
  let path: string;
  if (platform() === "win32") path = String.raw`\\.\pipe\nimbus-share-consent-` + randomUUID();
  else {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-share-consent-"));
    dirs.push(dir);
    path = join(dir, "s.sock");
  }
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  dbs.push(db);
  const broker = new ShareConsentBroker();
  const approval = shareApprovalDeps(broker, 60_000);
  const server = createIpcServer({
    listenPath: path,
    vault: createMockVault(),
    version: "0.0.0-test",
    onClientDisconnected: approval.onClientDisconnected,
    shareRpcCtx: {
      db,
      vault: createMockVault(),
      label: "test-host",
      now: () => 1000,
      collectSession: async () => ({
        turns: [{ role: "user", text: "hello", timestamp: 1 }],
        toolCalls: [],
      }),
      requestApproval: approval.requestApproval,
      respondApproval: approval.respondApproval,
      recordAudit: () => {},
      httpSink: { url: "" },
      listReplayTools: async () => ({}),
    },
  });
  bindShareConsentSend(broker, server);
  servers.push(server);
  await server.start();
  return { path, db, broker };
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

const isRequest = (m: Record<string, unknown>) => m["method"] === "share.approvalRequest";
const requestIdOf = (m: Record<string, unknown>) =>
  String((m["params"] as { requestId: string }).requestId);

/** A round trip on each client: a request sent to any of them before it would have arrived first. */
async function settle(...clients: LineClient[]): Promise<void> {
  for (const c of clients) await rpc(c, "share.list", {});
}

function startCreate(client: LineClient): string {
  const id = randomUUID();
  client.send({ jsonrpc: "2.0", id, method: "share.create", params: { sessionId: "s1" } });
  return id;
}

const storedShares = (db: Database) =>
  db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM share_records").get()?.n;

describe("share consent over the real IPC server", () => {
  test("a create's request reaches its creator only, and the creator's answer completes it", async () => {
    const { path } = await boot();
    const a = await connectAs(path, "cli");
    const others = [
      await connectAs(path, "cli"),
      await connectAs(path, "ui"),
      await connectAs(path, "editor"),
      await connectAs(path, "mcp"),
      await connectAs(path, undefined),
    ];
    const call = startCreate(a);
    const request = await a.next(isRequest);
    expect((request["params"] as { destination: unknown }).destination).toBeNull();
    await settle(...others);
    for (const o of others) expect(o.seen(isRequest)).toEqual([]);

    const answer = await rpc(a, "share.approvalRespond", {
      requestId: requestIdOf(request),
      approved: true,
    });
    expect(answer["result"]).toEqual({ matched: true });
    const done = await a.next((m) => m["id"] === call);
    expect((done["result"] as { status: string }).status).toBe("ok");
  });

  test("a request with no origin (a forward) reaches cli connections only", async () => {
    const { path, broker } = await boot();
    const cli1 = await connectAs(path, "cli");
    const cli2 = await connectAs(path, "cli");
    const rest = [
      await connectAs(path, "ui"),
      await connectAs(path, "editor"),
      await connectAs(path, "mcp"),
      await connectAs(path, undefined),
    ];
    const answer = forwardShareApproval(broker, 60_000)({}, [], {
      contentHash: "h1",
      destination: "peer:bob",
    });
    const r1 = await cli1.next(isRequest);
    await cli2.next(isRequest);
    await settle(...rest);
    for (const o of rest) expect(o.seen(isRequest)).toEqual([]);
    expect(r1["params"]).toMatchObject({
      kind: "forward",
      contentHash: "h1",
      destination: "peer:bob",
    });
    await rpc(cli2, "share.approvalRespond", { requestId: requestIdOf(r1), approved: false });
    expect(await answer).toBe(false);
  });

  test("an editor answers its own request; another editor's answer to it is unmatched", async () => {
    const { path } = await boot();
    const mine = await connectAs(path, "editor");
    const other = await connectAs(path, "editor");
    const call = startCreate(mine);
    const id = requestIdOf(await mine.next(isRequest));

    const foreign = await rpc(other, "share.approvalRespond", { requestId: id, approved: true });
    expect(foreign["result"]).toEqual({ matched: false });
    const own = await rpc(mine, "share.approvalRespond", { requestId: id, approved: false });
    expect(own["result"]).toEqual({ matched: true });
    const done = await mine.next((m) => m["id"] === call);
    expect((done["result"] as { status: string }).status).toBe("rejected");
  });

  test("a creator that disconnects mid-approval leaves nothing stored, and a late answer is unmatched", async () => {
    const { path, db, broker } = await boot();
    const creator = await connectAs(path, "cli");
    const owner = await connectAs(path, "cli");
    startCreate(creator);
    const id = requestIdOf(await creator.next(isRequest));

    creator.socket.destroy();
    for (let i = 0; i < 200 && broker.pendingIds().length > 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(broker.pendingIds()).toEqual([]);
    const late = await rpc(owner, "share.approvalRespond", { requestId: id, approved: true });
    expect(late["result"]).toEqual({ matched: false });
    expect(storedShares(db)).toBe(0);
  });
});
