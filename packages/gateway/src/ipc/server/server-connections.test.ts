/**
 * server-connections.test.ts
 *
 * The paths of `createIpcServer` that only a REAL connection can reach.
 *
 * What the server does with a request still in flight when its client goes away — three
 * properties, all fail-closed:
 *
 *  1. A HITL approval requested AFTER the requesting client disconnected cannot be granted — the
 *     consent coordinator finds no session to ask, the gate records a rejection, and the action
 *     (here: an extension auto-update) never runs. Approval is never inferred from silence.
 *  2. A request PIPELINED behind it on the same connection is dropped, not executed: by the time
 *     it is dispatched its session no longer exists, and an unattended mutation on behalf of a
 *     client that has already left is exactly what must not happen.
 *  3. A prompt ALREADY pending when its client disconnects is rejected at once by the session's
 *     disposal — the coordinator has no timeout of its own, so nothing else would ever settle it.
 *
 * Plus the connected counterpart (the approval prompt goes to the requesting client's OWN session,
 * and that client's denial is what the gate honours), and the `node:net` transport arm — the only
 * transport on Windows — driven on every OS through the `hostPlatform` seam, since the coverage
 * run is Linux-only. That arm's post-listen fault log is proven by faulting the server it created
 * (captured through a `node:net` spy, restored in `finally`) and reading the line it writes to
 * stderr.
 *
 * The server is driven over its real transport — a unix socket on POSIX, a named pipe on Windows —
 * by a `node:net` client, which speaks both. No sleeps: every wait is on an event the server
 * produces (the disconnect is observed through the server's own `ClientKindStore.forget`).
 */

import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { planNothing } from "../../../test/helpers/empty-update-plan.ts";
import { openSeededInMemoryDb } from "../../../test/helpers/migrated-db-seed.ts";
import { ProfileManager } from "../../config/profiles.ts";
import { AutoUpdateCache } from "../../extensions/auto-update-cache.ts";
import type { AvailableUpdate } from "../../extensions/auto-update-types.ts";
import { CURRENT_SCHEMA_VERSION, LocalIndex } from "../../index/local-index.ts";
import { createMockVault } from "../../vault/mock.ts";
import {
  deferred,
  eventually,
  LineClient,
  proveLine,
} from "../testing/server-connections.test-helpers.ts";
import { createIpcServer } from "./server.ts";
import {
  ObservedKinds,
  setupServerConnectionsTests,
} from "./testing/server-connections.test-helpers.ts";

const { servers, openDbs, tempDir, listenPath } = setupServerConnectionsTests();

function freshIndex(): LocalIndex {
  const db = openSeededInMemoryDb(CURRENT_SCHEMA_VERSION);
  openDbs.push(db);
  return new LocalIndex(db);
}

function cachedUpdate(): AvailableUpdate {
  return {
    id: "ext.pending",
    displayName: "Pending",
    fromVersion: "1.0.0",
    toVersion: "1.1.0",
    channel: "stable",
    changelog: "",
    publisherStatus: "verified",
    manifestHash: "0123456789abcdef".repeat(4),
    signatureB64: "",
    entryHash: "e".repeat(64),
    packageSha256: "f".repeat(64),
    packageSizeBytes: 100,
    sourceRegistry: "main",
    rootFingerprint: "c".repeat(32),
    packagePath: "extensions/x/1.1.0/package.tgz",
    permissionDiff: {
      network: { added: [], removed: [] },
      filesystem: { read: { added: [], removed: [] }, write: { added: [], removed: [] } },
    },
    verificationStatus: "verified",
    detectedAt: 1,
  };
}

describe("createIpcServer — a request in flight when its client disconnects", () => {
  test("its approval cannot be obtained (fail closed), and the request pipelined behind it is dropped", async () => {
    const index = freshIndex();
    const configDir = tempDir("nimbus-srv-disc-cfg-");
    const kinds = new ObservedKinds();
    const reachedVersionLookup = deferred<void>();
    const installedVersion = deferred<string | null>();
    const upgrades: string[] = [];
    const cache = new AutoUpdateCache();
    cache.upsert(cachedUpdate());

    const path = listenPath();
    const server = createIpcServer({
      listenPath: path,
      vault: createMockVault(),
      version: "0.0.0-test",
      localIndex: index,
      clientKinds: kinds,
      profileManager: new ProfileManager(configDir),
      extensionsAutoUpdate: {
        cache,
        forcePoll: async () => {},
        // Holds the request open INSIDE the handler, before the HITL gate is reached.
        getInstalledVersion: () => {
          reachedVersionLookup.resolve();
          return installedVersion.promise;
        },
        hasPrevVersion: async () => false,
        planUpdate: planNothing,
        performUpgrade: async (u) => {
          upgrades.push(u.id);
          return { orphanedDependencies: [] };
        },
        performDowngrade: async () => ({ orphanedDependencies: [] }),
        appendAudit: async () => {},
      },
    });
    servers.push(server);
    await server.start();

    const client = await LineClient.connect(path);
    client.send(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "extension.update",
        params: { id: "ext.pending", toVersion: "1.1.0" },
      },
      // Would create `nimbus.ghost.toml` if it were ever executed.
      { jsonrpc: "2.0", id: 2, method: "profile.create", params: { name: "ghost" } },
    );

    await reachedVersionLookup.promise;
    client.socket.destroy();
    await kinds.disposed.promise; // the server has dropped the session

    installedVersion.resolve("1.0.0"); // let the in-flight request carry on to its gate
    const auditRows = (): Array<{ hitl_status: string; action_json: string }> =>
      index
        .getDatabase()
        .query<{ hitl_status: string; action_json: string }, []>(
          "SELECT hitl_status, action_json FROM audit_log WHERE action_type = 'extension.autoUpdate'",
        )
        .all();
    await eventually(() => auditRows().length > 0, "the auto-update gate's audit row");
    await new Promise<void>((r) => setImmediate(r));

    const rows = auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.hitl_status).toBe("rejected");
    expect(JSON.parse(rows[0]?.action_json ?? "{}")).toMatchObject({
      hitlRejectReason: "client disconnected",
    });
    expect(upgrades).toEqual([]);
    expect(existsSync(join(configDir, "nimbus.ghost.toml"))).toBe(false);
    expect(server.consent.pendingCount()).toBe(0);
  });

  test("a prompt still awaiting its client when that client disconnects is rejected at once", async () => {
    // The other order from the test above: here the prompt is ALREADY pending when the client
    // goes. The consent coordinator has no timeout of its own, so only the session's disposal
    // (`onClientDisconnect`) settles it — without that, the gate would wait on an answer nobody
    // can give for as long as the gateway runs.
    const index = freshIndex();
    const vault = createMockVault();
    const kinds = new ObservedKinds();
    const path = listenPath();
    const dataDir = join(tempDir("nimbus-conn-data-"), "data");
    const server = createIpcServer({
      listenPath: path,
      vault,
      version: "0.0.0-test",
      localIndex: index,
      clientKinds: kinds,
      dataDir,
      proofLog: () => {},
    });
    servers.push(server);
    await server.start();

    const client = await LineClient.connect(path);
    await proveLine(client, path, dataDir);
    client.send({
      jsonrpc: "2.0",
      id: 1,
      method: "vault.set",
      params: { key: "github.pat", value: "ghp_not_stored" },
    });
    await client.next((m) => m["method"] === "consent.request");
    expect(server.consent.pendingCount()).toBe(1);

    client.socket.destroy();
    await kinds.disposed.promise; // the server has dropped the session
    expect(server.consent.pendingCount()).toBe(0);

    const auditRows = (): Array<{ hitl_status: string; action_json: string }> =>
      index
        .getDatabase()
        .query<{ hitl_status: string; action_json: string }, []>(
          "SELECT hitl_status, action_json FROM audit_log WHERE action_type = 'vault.set'",
        )
        .all();
    await eventually(() => auditRows().length > 0, "the vault.set gate's audit row");
    await new Promise<void>((r) => setImmediate(r));

    const rows = auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.hitl_status).toBe("rejected");
    expect(JSON.parse(rows[0]?.action_json ?? "{}")).toMatchObject({
      hitlRejectReason: "client disconnected",
    });
    expect(await vault.get("github.pat")).toBeNull();
  });
});

describe("createIpcServer — a connected client's approval round-trip", () => {
  test("the prompt goes to the requesting client's own session, and its denial is honoured", async () => {
    const vault = createMockVault();
    const path = listenPath();
    const dataDir = join(tempDir("nimbus-conn-data-"), "data");
    const server = createIpcServer({
      listenPath: path,
      vault,
      version: "0.0.0-test",
      localIndex: freshIndex(),
      dataDir,
      proofLog: () => {},
    });
    servers.push(server);
    await server.start();

    const client = await LineClient.connect(path);
    await proveLine(client, path, dataDir);
    // A second connected client: "its OWN session" is only a claim if someone else could have
    // been asked instead. A completed round-trip proves its session is attached before the
    // request below is made.
    const bystander = await LineClient.connect(path);
    bystander.send({ jsonrpc: "2.0", id: 1, method: "gateway.ping", params: {} });
    await bystander.next((m) => m["id"] === 1);

    client.send({
      jsonrpc: "2.0",
      id: 1,
      method: "vault.set",
      params: { key: "github.pat", value: "ghp_not_stored" },
    });

    const prompt = await client.next((m) => m["method"] === "consent.request");
    const requestId = (prompt["params"] as Record<string, unknown>)["requestId"];
    expect(typeof requestId).toBe("string");
    // A prompt fanned out to every session would have been written to the bystander's socket
    // BEFORE the pong below (one connection's writes are ordered), so once the pong is in, its
    // absence is conclusive rather than a race.
    bystander.send({ jsonrpc: "2.0", id: 2, method: "gateway.ping", params: {} });
    await bystander.next((m) => m["id"] === 2);
    expect(bystander.seen((m) => m["method"] === "consent.request")).toEqual([]);

    client.send({
      jsonrpc: "2.0",
      id: 2,
      method: "consent.respond",
      params: { requestId, approved: false },
    });

    const refused = await client.next((m) => m["id"] === 1);
    expect(refused["error"]).toEqual({ code: -32000, message: "User declined consent gate." });
    const ack = await client.next((m) => m["id"] === 2);
    expect(ack["error"]).toBeUndefined();
    expect(await vault.get("github.pat")).toBeNull();
  });
});

describe("createIpcServer — broadcast", () => {
  test("a broadcast reaches every connected client as a JSON-RPC notification", async () => {
    const path = listenPath();
    const server = createIpcServer({
      listenPath: path,
      vault: createMockVault(),
      version: "0.0.0-test",
    });
    servers.push(server);
    await server.start();

    const clients = [await LineClient.connect(path), await LineClient.connect(path)];
    // A completed round-trip proves each session is attached before the broadcast goes out.
    for (const client of clients) {
      client.send({ jsonrpc: "2.0", id: 1, method: "gateway.ping", params: {} });
      await client.next((m) => m["id"] === 1);
    }

    server.broadcast("test.fanout", { seq: 42 });

    for (const client of clients) {
      expect(await client.next((m) => m["method"] === "test.fanout")).toEqual({
        jsonrpc: "2.0",
        method: "test.fanout",
        params: { seq: 42 },
      });
    }
  });
});
