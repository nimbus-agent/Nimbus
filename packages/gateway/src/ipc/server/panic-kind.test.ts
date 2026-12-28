/**
 * panic-kind.test.ts
 *
 * I63 for `panic.plan` / `panic.run` / `team.revokePeer` (`nimbus panic`), end to end through the real IPC server: the
 * connection's own `session.declareKind` decides whether they are served. A socket that declared
 * `editor`, and one that declared nothing, are refused both before anything changes; a `cli` socket
 * is served `panic.plan` (positive control). Driven over the real transport by `LineClient`.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { memVault } from "../../../test/fixtures/data-test-helpers.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { PanicLatch } from "../../panic/panic-latch.ts";
import { type LocalBaseline, PolicyGate } from "../../policy/policy-gate.ts";
import { PolicyStore } from "../../policy/policy-store.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { LineClient, openSockets } from "../testing/server-connections.test-helpers.ts";
import type { IPCServer } from "../types.ts";
import { createIpcServer } from "./server.ts";

const SECRET = "s3cr3t-panic-kind-sentinel";
const BASELINE: LocalBaseline = {
  retentionDays: 7,
  hitlRequired: new Set(),
  quorum: new Map(),
  capabilitiesDisabled: new Set(),
};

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
  if (platform() === "win32") return String.raw`\\.\pipe\nimbus-panic-kind-` + randomUUID();
  const dir = mkdtempSync(join(tmpdir(), "nimbus-panic-kind-"));
  dirs.push(dir);
  return join(dir, "s.sock");
}

async function boot(): Promise<{
  path: string;
  latch: PanicLatch;
  vault: NimbusVault;
  index: LocalIndex;
}> {
  const db = new Database(":memory:");
  dbs.push(db);
  LocalIndex.ensureSchema(db);
  const store = new PolicyStore(db);
  const vault = memVault();
  await vault.set("http_api.deployment_token", SECRET);
  const latch = new PanicLatch();
  const path = listenPath();
  const index = new LocalIndex(db);
  index.addLanPeer({
    peerId: "peer:a",
    peerPubkey: new Uint8Array(32).fill(3),
    direction: "inbound",
    displayName: "laptop",
  });
  const server = createIpcServer({
    listenPath: path,
    vault,
    version: "0.0.0-test",
    localIndex: index,
    panicLatch: latch,
    panicPolicy: { store, gate: new PolicyGate(store, BASELINE) },
  });
  servers.push(server);
  await server.start();
  return { path, latch, vault, index };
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

describe("panic.* through the real IPC server (I63)", () => {
  test("a socket that declared editor, and an undeclared one, are refused both methods; nothing changes", async () => {
    const { path, latch, vault } = await boot();
    const editor = await LineClient.connect(path);
    await rpc(editor, "session.declareKind", { kind: "editor" });
    const undeclared = await LineClient.connect(path);
    for (const client of [editor, undeclared]) {
      for (const [method, params] of [
        ["panic.plan", {}],
        ["panic.run", { confirm: "panic" }],
      ] as const) {
        const reply = await rpc(client, method, params);
        expect(reply["result"]).toBeUndefined();
        const error = reply["error"] as { code: number; message: string };
        expect(error.code).toBe(-32000);
        expect(error.message).toStartWith("ERR_PANIC_FORBIDDEN_CLIENT: ");
      }
    }
    expect(latch.tripped).toBe(false);
    expect(await vault.get("http_api.deployment_token")).toBe(SECRET);
  });

  test("a socket that declared cli is served panic.plan (positive control), with no Vault value", async () => {
    const { path } = await boot();
    const cli = await LineClient.connect(path);
    await rpc(cli, "session.declareKind", { kind: "cli" });
    const reply = await rpc(cli, "panic.plan", {});
    expect(reply["error"]).toBeUndefined();
    expect(reply["result"]).toMatchObject({ counts: { http_bearers: 1 } });
    expect(JSON.stringify(reply)).not.toContain(SECRET);
  });

  test("team.revokePeer: refused to editor and undeclared sockets; a cli socket revokes the peer", async () => {
    const { path, index } = await boot();
    const editor = await LineClient.connect(path);
    await rpc(editor, "session.declareKind", { kind: "editor" });
    const undeclared = await LineClient.connect(path);
    for (const client of [editor, undeclared]) {
      const reply = await rpc(client, "team.revokePeer", { peer: "laptop" });
      expect(reply["result"]).toBeUndefined();
      const error = reply["error"] as { code: number; message: string };
      expect(error.code).toBe(-32000);
      expect(error.message).toStartWith("ERR_TEAM_REVOKE_FORBIDDEN_CLIENT: ");
    }
    expect(index.listLanPeers()).toHaveLength(1);
    const cli = await LineClient.connect(path);
    await rpc(cli, "session.declareKind", { kind: "cli" });
    const reply = await rpc(cli, "team.revokePeer", { peer: "laptop" });
    expect(reply["result"]).toMatchObject({ peerId: "peer:a", pairingRemoved: true });
    expect(index.listLanPeers()).toHaveLength(0);
  });
});
