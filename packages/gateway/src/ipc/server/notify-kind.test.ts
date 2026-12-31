/**
 * `notifyKind`, end to end through the real IPC server: a notification for one kind reaches each
 * connection that declared it and no other. The approval prompts rely on it.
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
  if (platform() === "win32") return String.raw`\\.\pipe\nimbus-notify-kind-` + randomUUID();
  const dir = mkdtempSync(join(tmpdir(), "nimbus-notify-kind-"));
  dirs.push(dir);
  return join(dir, "s.sock");
}

async function boot(): Promise<{ path: string; server: IPCServer }> {
  const path = listenPath();
  const server = createIpcServer({
    listenPath: path,
    vault: createMockVault(),
    version: "0.0.0-test",
  });
  servers.push(server);
  await server.start();
  return { path, server };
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

const METHOD = "test.forTheApp";
const isIt = (m: Record<string, unknown>) => m["method"] === METHOD;

describe("notifyKind through the real IPC server", () => {
  test("reaches each connection that declared the kind, and only those", async () => {
    const { path, server } = await boot();
    const app = await LineClient.connect(path);
    const editor = await LineClient.connect(path);
    const cli = await LineClient.connect(path);
    await rpc(app, "session.declareKind", { kind: "ui" });
    await rpc(editor, "session.declareKind", { kind: "editor" });
    await rpc(cli, "session.declareKind", { kind: "cli" });

    expect(server.notifyKind("ui", METHOD, { n: 1 })).toBe(1);
    expect((await app.next(isIt))["params"]).toEqual({ n: 1 });

    // A round trip on each after it: anything sent to them would have arrived first.
    await rpc(editor, "session.declareKind", { kind: "editor" });
    await rpc(cli, "session.declareKind", { kind: "cli" });
    expect(editor.seen(isIt)).toEqual([]);
    expect(cli.seen(isIt)).toEqual([]);
  });

  test("answers 0 when no connection has that kind", async () => {
    const { path, server } = await boot();
    const cli = await LineClient.connect(path);
    await rpc(cli, "session.declareKind", { kind: "cli" });
    expect(server.notifyKind("ui", METHOD, {})).toBe(0);
  });
});
