/** `gateway.stop` through the real IPC server: who may ask, and what is answered. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";

import { createMockVault } from "../../vault/mock.ts";
import { checkLanMethodAllowed } from "../lan-rpc.ts";
import type { GatewayStopHandler, StopAnswer } from "../stop-rpc.ts";
import { LineClient, openSockets } from "../testing/server-connections.test-helpers.ts";
import type { IPCServer } from "../types.ts";
import { createIpcServer } from "./server.ts";

const METHOD = "gateway.stop";
const APPLY = { what: "Terraform apply", startedAt: 1_000 };
const servers: IPCServer[] = [];
let dir: string;
let asked: boolean[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-stop-rpc-"));
  asked = [];
});
afterEach(async () => {
  for (const sock of openSockets.splice(0)) sock.destroy();
  for (const server of servers.splice(0)) await server.stop();
  rmSync(dir, { recursive: true, force: true });
});

function handler(answer: StopAnswer): GatewayStopHandler {
  return {
    runningChanges: () => answer.changes,
    request: (force) => {
      asked.push(force);
      return answer;
    },
  };
}

async function boot(stopHandler?: GatewayStopHandler): Promise<string> {
  const path =
    platform() === "win32"
      ? String.raw`\\.\pipe\nimbus-stop-rpc-` + randomUUID()
      : join(dir, "s.sock");
  const server = createIpcServer({
    listenPath: path,
    vault: createMockVault(),
    version: "0.0.0-test",
  });
  if (stopHandler !== undefined) server.setStopHandler(stopHandler);
  servers.push(server);
  await server.start();
  return path;
}

async function call(path: string, kind: string, params: unknown): Promise<Record<string, unknown>> {
  const client = await LineClient.connect(path);
  const rpc = async (method: string, p: unknown): Promise<Record<string, unknown>> => {
    const id = randomUUID();
    client.send({ jsonrpc: "2.0", id, method, params: p });
    return await client.next((m) => m["id"] === id);
  };
  await rpc("session.declareKind", { kind });
  return await rpc(METHOD, params);
}

const PID = { pid: process.pid };

describe("gateway.stop", () => {
  test("the owner's CLI and desktop app are answered, with or without force", async () => {
    const path = await boot(handler({ stopping: true, changes: [] }));
    expect((await call(path, "cli", PID))["result"]).toEqual({ stopping: true, changes: [] });
    expect((await call(path, "ui", { ...PID, force: true }))["result"]).toEqual({
      stopping: true,
      changes: [],
    });
    expect(asked).toEqual([false, true]);
  });

  test("a refusal names the running change and nothing else of it", async () => {
    const change = { ...APPLY, workdir: "/home/me/infra" };
    const path = await boot(handler({ stopping: false, changes: [change] }));
    expect((await call(path, "cli", PID))["result"]).toEqual({ stopping: false, changes: [APPLY] });
  });

  test.each(["editor", "mcp", "unknown"])("a connection of kind %s is refused", async (kind) => {
    const path = await boot(handler({ stopping: true, changes: [] }));
    expect(JSON.stringify((await call(path, kind, PID))["error"])).toContain(
      kind === "mcp" ? "ERR_MCP_FORBIDDEN_METHOD" : "ERR_OWNER_ONLY",
    );
    expect(asked).toEqual([]);
  });

  test("a request for another gateway, or without a pid, stops nothing", async () => {
    const path = await boot(handler({ stopping: true, changes: [] }));
    for (const params of [{ pid: process.pid + 1 }, { pid: String(process.pid) }, {}, undefined]) {
      const { error } = await call(path, "cli", params);
      expect(JSON.stringify(error)).toContain("not the process id of this gateway");
    }
    expect(JSON.stringify((await call(path, "cli", { ...PID, force: "yes" }))["error"])).toContain(
      "force must be true or false",
    );
    expect(asked).toEqual([]);
  });

  test("a gateway that has nothing to stop it with does not know the method", async () => {
    const { error } = await call(await boot(), "cli", PID);
    expect(error).toMatchObject({ code: -32601 });
  });

  test("it is refused over the network", () => {
    expect(() => checkLanMethodAllowed(METHOD, { peerId: "p", writeAllowed: true })).toThrow(
      /not callable over LAN/,
    );
  });
});
