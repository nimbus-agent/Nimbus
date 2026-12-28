/**
 * I69 at the gateway's socket: a request that holds a planted decoy is refused with nothing said, and only the
 * owner's own proven client is ever sent one. `honeytoken.*` needs that proof too, and LAN and agents have no way in.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HITL_REQUIRED, isOwnerOnlyActionType } from "../engine/executor.ts";
import { HoneytokenService } from "../honeytoken/service.ts";
import {
  type PlantedForTest,
  plantForTest,
  unplantForTest,
} from "../honeytoken/testing/planted.test-helpers.ts";
import { LocalIndex } from "../index/local-index.ts";
import { checkLanMethodAllowed } from "../ipc/lan-rpc.ts";
import { proofKeyFileName } from "../ipc/proof/ipc-proof-crypto.ts";
import { createIpcServer } from "../ipc/server/server.ts";
import { declared, rpc } from "../ipc/testing/guard-masking.test-helpers.ts";
import { proveConnection } from "../ipc/testing/prove-connection.test-helpers.ts";
import { type LineClient, openSockets } from "../ipc/testing/server-connections.test-helpers.ts";
import type { IPCServer } from "../ipc/types.ts";
import { createMockVault } from "../vault/mock.ts";

const METHODS = ["plant", "list", "status", "alerts", "ack", "remove"].map(
  (m) => `honeytoken.${m}`,
);

let root: string;
let path: string;
let server: IPCServer;
let decoy: PlantedForTest;
let db: Database;

beforeEach(async () => {
  decoy = plantForTest();
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  root = mkdtempSync(join(tmpdir(), "nimbus-i69-"));
  path =
    process.platform === "win32"
      ? String.raw`\\.\pipe\nimbus-i69-` + randomUUID()
      : join(root, "s.sock");
  server = createIpcServer({
    listenPath: path,
    vault: createMockVault(),
    version: "0.0.0-test",
    dataDir: join(root, "data"),
    proofLog: () => {},
    // `gateway.ping` answers with this: what an agent could be shown.
    getEmbeddingStatus: () => ({ seen: decoy.github }),
    honeytokens: new HoneytokenService({ db, vault: createMockVault(), dataDir: "" }),
  });
  await server.start();
});
afterEach(async () => {
  for (const s of openSockets.splice(0)) s.destroy();
  await server.stop();
  unplantForTest();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

async function prove(client: LineClient): Promise<void> {
  await proveConnection(
    async (method, params) => (await rpc(client, method, params))["result"],
    join(root, "data", proofKeyFileName(path, process.platform)),
  );
}

describe("a request that holds a decoy", () => {
  test.each(["cli", "mcp", undefined])(
    "from %p: refused, reported, not explained",
    async (kind) => {
      const client = await declared(path, kind);
      const reply = await rpc(client, "gateway.ping", { note: [decoy.github] });
      expect(reply["error"]).toMatchObject({ code: -32603, message: "Internal error" });
      expect(JSON.stringify(reply)).not.toContain("oneytoken");
      expect(decoy.sightings()).toMatchObject([{ place: "ipc", detail: "gateway.ping" }]);
      expect((await rpc(client, "gateway.ping", {}))["error"]).toBeUndefined();
    },
  );
});

describe("an answer that would hold a decoy", () => {
  test("is redacted for an agent, and for a client that only says it is the owner's", async () => {
    for (const kind of ["mcp", "editor", "cli", undefined]) {
      const reply = JSON.stringify(await rpc(await declared(path, kind), "gateway.ping", {}));
      expect(reply).not.toContain(decoy.github);
      expect(reply).toContain("[REDACTED]");
    }
  });

  test("is the owner's to see once the key-file proof is complete", async () => {
    const client = await declared(path, "cli");
    await prove(client);
    expect(JSON.stringify(await rpc(client, "gateway.ping", {}))).toContain(decoy.github);
  });
});

describe("I69 - at the socket", () => {
  test("honeytoken.* needs the proof, is refused over LAN, and ending an alert is the owner's alone", async () => {
    const client = await declared(path, "cli");
    for (const method of METHODS) {
      expect(JSON.stringify((await rpc(client, method, {}))["error"])).toContain(
        "ERR_CHANNEL_UNPROVEN",
      );
      expect(() => checkLanMethodAllowed(method, { peerId: "p", writeAllowed: true })).toThrow();
    }
    await prove(client);
    expect((await rpc(client, "honeytoken.status", {}))["result"]).toMatchObject({ openAlerts: 0 });
    expect(HITL_REQUIRED.has("honeytoken.acknowledge")).toBe(true);
    expect(isOwnerOnlyActionType("honeytoken.acknowledge")).toBe(true);
  });
});
