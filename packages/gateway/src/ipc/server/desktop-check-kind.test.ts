/**
 * desktop-check-kind.test.ts
 *
 * Phase 9 slice 4c-1, end to end through the real IPC server: `updater.requestDesktopCheck` sends
 * `updater.desktopCheckRequested` to the connections that declared `ui` (the desktop app) and to no
 * other, and answers how many got it. Driven over the real transport (a unix socket on POSIX, a
 * named pipe on Windows) by `LineClient`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { createMockVault } from "../../vault/mock.ts";
import { LineClient, openSockets } from "../testing/server-connections.test-helpers.ts";
import type { IPCServer } from "../types.ts";
import { createIpcServer } from "./server.ts";

const servers: IPCServer[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const sock of openSockets.splice(0)) sock.destroy();
  for (const server of servers.splice(0)) await server.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function listenPath(): string {
  if (platform() === "win32") return String.raw`\\.\pipe\nimbus-desktop-check-` + randomUUID();
  const dir = mkdtempSync(join(tmpdir(), "nimbus-desktop-check-"));
  dirs.push(dir);
  return join(dir, "s.sock");
}

async function boot(): Promise<string> {
  const path = listenPath();
  // No updater, as in a desktop install: the request must still be answered.
  const server = createIpcServer({
    listenPath: path,
    vault: createMockVault(),
    version: "0.0.0-test",
    updaterUnavailableReason:
      "Installed with the Nimbus desktop app — updates come through the app.",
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

const isCheck = (m: Record<string, unknown>) => m["method"] === "updater.desktopCheckRequested";

describe("updater.requestDesktopCheck through the real IPC server", () => {
  test("reaches each connection that declared ui, and only those", async () => {
    const path = await boot();
    const app = await LineClient.connect(path);
    const editor = await LineClient.connect(path);
    const cli = await LineClient.connect(path);
    await rpc(app, "session.declareKind", { kind: "ui" });
    await rpc(editor, "session.declareKind", { kind: "editor" });
    await rpc(cli, "session.declareKind", { kind: "cli" });

    const reply = await rpc(cli, "updater.requestDesktopCheck", {});
    expect(reply["result"]).toEqual({ delivered: 1 });
    expect((await app.next(isCheck))["params"]).toEqual({});

    // A round trip on each after the request: anything sent to them would have arrived first.
    await rpc(editor, "session.declareKind", { kind: "editor" });
    await rpc(cli, "session.declareKind", { kind: "cli" });
    expect(editor.seen(isCheck)).toEqual([]);
    expect(cli.seen(isCheck)).toEqual([]);
  });

  test("answers 0 when no desktop app is connected", async () => {
    const path = await boot();
    const cli = await LineClient.connect(path);
    await rpc(cli, "session.declareKind", { kind: "cli" });
    expect((await rpc(cli, "updater.requestDesktopCheck", {}))["result"]).toEqual({
      delivered: 0,
    });
  });
});
