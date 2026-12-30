/** `gateway.restartCheck` through the real IPC server: what `nimbus init` reads before a restart. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";

import { workflowRunLock } from "../../automation/workflow-run-lock.ts";
import {
  RAISE_TEAM_REQUEST,
  resetTeamRequests,
} from "../../federation/testing/team-requests.test-helpers.ts";
import type { FleetScheduler } from "../../fleet/fleet-scheduler.ts";
import { recordLoadedRoots } from "../../index/loaded-roots.ts";
import type { SyncScheduler } from "../../sync/scheduler.ts";
import { createMockVault } from "../../vault/mock.ts";
import { LongRunningJobRegistry } from "../_lib/long-running.ts";
import type { FleetRpcCtx } from "../fleet-rpc.ts";
import { checkLanMethodAllowed } from "../lan-rpc.ts";
import { handleRestartCheck, type RestartCheckContext } from "../restart-check-rpc.ts";
import { LineClient, openSockets } from "../testing/server-connections.test-helpers.ts";
import type { IPCServer } from "../types.ts";
import type { ServerCtx } from "./context.ts";
import { tryDispatchRestartCheckRpc } from "./dispatchers/restart-check-rpcs.ts";
import type { CreateIpcServerOptions } from "./options.ts";
import { createIpcServer } from "./server.ts";

const METHOD = "gateway.restartCheck";
const servers: IPCServer[] = [];
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-restart-check-"));
});
afterEach(async () => {
  for (const sock of openSockets.splice(0)) sock.destroy();
  for (const server of servers.splice(0)) await server.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function boot(over: Partial<CreateIpcServerOptions> = {}): Promise<string> {
  const path =
    platform() === "win32"
      ? String.raw`\\.\pipe\nimbus-restart-check-` + randomUUID()
      : join(dir, "s.sock");
  const server = createIpcServer({
    listenPath: path,
    vault: createMockVault(),
    version: "0.0.0-test",
    ...over,
  });
  servers.push(server);
  await server.start();
  return path;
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

async function connectAs(path: string, kind: string): Promise<LineClient> {
  const client = await LineClient.connect(path);
  await rpc(client, "session.declareKind", { kind });
  return client;
}

const IDLE = { rootLoaded: false, pendingApprovals: 0, runningTasks: 0, desktopApp: false };

describe("gateway.restartCheck", () => {
  test("an idle gateway that never read the folder", async () => {
    const cli = await connectAs(await boot(), "cli");
    expect((await rpc(cli, METHOD, { root: dir }))["result"]).toEqual(IDLE);
  });

  test("a folder read at start is loaded", async () => {
    const syncScheduler = {} as unknown as SyncScheduler;
    recordLoadedRoots(syncScheduler, [{ path: dir }]);
    const cli = await connectAs(await boot({ syncScheduler }), "cli");
    expect((await rpc(cli, METHOD, { root: dir }))["result"]).toEqual({
      ...IDLE,
      rootLoaded: true,
    });
  });

  test("a connected desktop app is seen, and forgotten once it is gone", async () => {
    const path = await boot();
    const cli = await connectAs(path, "cli");
    const app = await connectAs(path, "ui");
    expect((await rpc(cli, METHOD, { root: dir }))["result"]).toEqual({
      ...IDLE,
      desktopApp: true,
    });
    app.socket.destroy();
    let last: unknown;
    for (let i = 0; i < 100; i += 1) {
      last = (await rpc(cli, METHOD, { root: dir }))["result"];
      if ((last as { desktopApp: boolean }).desktopApp === false) break;
      await Bun.sleep(10);
    }
    expect(last).toEqual(IDLE);
  });

  test("a workflow, a background job and a fleet run each count as one task", async () => {
    const scheduler = { isRunning: () => true } as unknown as FleetScheduler;
    const cli = await connectAs(
      await boot({ fleetRpcCtx: { scheduler } as unknown as FleetRpcCtx }),
      "cli",
    );
    const release = Promise.withResolvers<void>();
    const registry = new LongRunningJobRegistry();
    const { jobId } = registry.start({
      jobIdPrefix: "t",
      progressMethod: "t.progress",
      doneMethod: "t.done",
      errorMethod: "t.error",
      emit: () => undefined,
      run: () => release.promise,
    });
    const workflow = workflowRunLock.withLock("wf-restart-check", () => release.promise);

    expect((await rpc(cli, METHOD, { root: dir }))["result"]).toEqual({ ...IDLE, runningTasks: 3 });

    release.resolve();
    await Promise.all([workflow, registry.awaitJob(jobId)]);
    expect((await rpc(cli, METHOD, { root: dir }))["result"]).toEqual({ ...IDLE, runningTasks: 1 });
  });

  test("a server context without the request and connection counters still answers", async () => {
    const ctx = {
      options: {},
      consentImpl: { pendingCount: () => 1 },
      streamRegistry: { askCount: () => 2 },
      getClientKind: () => "cli",
    } as unknown as ServerCtx;
    expect(await tryDispatchRestartCheckRpc(ctx, METHOD, { root: dir }, "c1")).toEqual({
      ...IDLE,
      pendingApprovals: 1,
      runningTasks: 2,
    });
  });

  test("the dispatcher rejects a refusal and never throws it at once", async () => {
    const ctx = { options: {}, getClientKind: () => "editor" } as unknown as ServerCtx;
    const outcome = tryDispatchRestartCheckRpc(ctx, METHOD, { root: dir }, "c1");
    await expect(outcome).rejects.toThrow(/ERR_OWNER_ONLY/);
  });

  test("everything a colleague asked that still waits counts", async () => {
    const cli = await connectAs(await boot(), "cli");
    for (const raise of Object.values(RAISE_TEAM_REQUEST)) void raise(60_000);
    const waiting = (await rpc(cli, METHOD, { root: dir }))["result"];
    resetTeamRequests();
    expect(waiting).toEqual({ ...IDLE, pendingApprovals: 5 });
    expect((await rpc(cli, METHOD, { root: dir }))["result"]).toEqual(IDLE);
  });

  test("another kind of connection is refused, and so is a paired peer", async () => {
    const path = await boot();
    for (const kind of ["editor", "mcp", "something"]) {
      const client = await connectAs(path, kind);
      const reply = await rpc(client, METHOD, { root: dir });
      expect(JSON.stringify(reply["error"])).toContain(
        kind === "mcp" ? "ERR_MCP_FORBIDDEN_METHOD" : "ERR_OWNER_ONLY",
      );
    }
    expect(() => checkLanMethodAllowed(METHOD, { peerId: "p", writeAllowed: true })).toThrow(
      /not callable over LAN/,
    );
  });

  test("a missing or relative folder is refused", () => {
    const ctx: RestartCheckContext = {
      callerKind: "cli",
      isRootLoaded: () => false,
      pendingApprovals: () => 2,
      runningTasks: [],
      desktopApp: () => false,
    };
    for (const params of [undefined, {}, { root: 3 }, { root: "src" }]) {
      expect(() => handleRestartCheck(params, ctx)).toThrow(/absolute root path/);
    }
    expect(handleRestartCheck({ root: dir }, ctx).pendingApprovals).toBe(2);
  });
});
