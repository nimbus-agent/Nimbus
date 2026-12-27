/**
 * `approvals.changed` over the real IPC server: it reaches the connections that may read the
 * approvals queue (cli, ui, editor) and no other — not an outside agent (`mcp`), not an undeclared
 * connection — and carries a count and a timestamp only.
 */
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";

import { createIpcServer } from "../../ipc/server/server.ts";
import { LineClient, openSockets } from "../../ipc/testing/server-connections.test-helpers.ts";
import type { IPCServer } from "../../ipc/types.ts";
import { createMockVault } from "../../vault/mock.ts";
import {
  APPROVALS_CHANGED_NOTIFICATION,
  type ApprovalsChangedIpc,
  approvalsChangedSender,
  captureQueueHooks,
} from "./approvals-changed-wiring.ts";

const servers: IPCServer[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const sock of openSockets.splice(0)) sock.destroy();
  for (const server of servers.splice(0)) await server.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function boot(): Promise<{ path: string; server: IPCServer }> {
  let path: string;
  if (platform() === "win32") path = String.raw`\\.\pipe\nimbus-approvals-changed-` + randomUUID();
  else {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-approvals-changed-"));
    dirs.push(dir);
    path = join(dir, "s.sock");
  }
  const server = createIpcServer({
    listenPath: path,
    vault: createMockVault(),
    version: "0.0.0-test",
  });
  servers.push(server);
  await server.start();
  return { path, server };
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

const isChanged = (m: Record<string, unknown>) => m["method"] === APPROVALS_CHANGED_NOTIFICATION;

test("reaches cli, ui and editor connections, and no mcp or undeclared one", async () => {
  const { path, server } = await boot();
  const readers = [
    await connectAs(path, "cli"),
    await connectAs(path, "ui"),
    await connectAs(path, "editor"),
  ];
  const others = [await connectAs(path, "mcp"), await connectAs(path, undefined)];
  const holder: { current: ApprovalsChangedIpc | undefined } = { current: server };

  approvalsChangedSender(holder)({ pending: 2, nextExpiresAt: 5_000 });

  for (const r of readers) {
    const n = await r.next(isChanged);
    expect(n["params"]).toEqual({ pending: 2, nextExpiresAt: 5_000 });
  }
  // A round trip on each other connection: a notification sent before it would have arrived first.
  for (const o of others) await rpc(o, "gateway.ping", {});
  for (const o of others) expect(o.seen(isChanged)).toEqual([]);
});

test("before the server exists, the send does nothing", () => {
  expect(() =>
    approvalsChangedSender({ current: undefined })({ pending: 1, nextExpiresAt: 1 }),
  ).not.toThrow();
});

test("a kind whose send throws does not stop the others", () => {
  const sent: string[] = [];
  const ipc: ApprovalsChangedIpc = {
    notifyKind: (kind) => {
      if (kind === "cli") throw new Error("socket gone");
      sent.push(kind);
      return 1;
    },
  };
  approvalsChangedSender({ current: ipc })({ pending: 0, nextExpiresAt: null });
  expect(sent.sort()).toEqual(["editor", "ui"]);
});

test("the capture gate's hooks: the toast keeps its fixed text, and the event waits for bindIpc", () => {
  const toasts: string[] = [];
  const q = captureQueueHooks((title, body) => toasts.push(`${title}|${body}`));
  q.hooks.onActionProposed?.(3);
  expect(toasts).toEqual([
    "Nimbus: agent proposals waiting|3 agent proposals waiting. Review in the Nimbus app or with: nimbus approvals",
  ]);
  const sent: unknown[] = [];
  q.hooks.onActionQueueChanged?.({ pending: 1, nextExpiresAt: 9 });
  expect(sent).toEqual([]);
  q.bindIpc({ notifyKind: (_k, _m, p) => sent.push(p) });
  q.hooks.onActionQueueChanged?.({ pending: 1, nextExpiresAt: 9 });
  expect(sent).toHaveLength(3);
});
