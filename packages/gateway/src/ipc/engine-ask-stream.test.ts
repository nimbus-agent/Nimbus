import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockVault } from "../vault/mock.ts";
import type { AgentInvokeHandler } from "./agent-invoke.ts";
import { createIpcServer } from "./server/index.ts";
import { declared, rpc } from "./testing/guard-masking.test-helpers.ts";
import { openSockets } from "./testing/server-connections.test-helpers.ts";
import type { IPCServer } from "./types.ts";

// `engine.askStream` over the real transport: a unix socket on POSIX, a named pipe on Windows.
let server: IPCServer | undefined;
let dir: string | undefined;

async function boot(agentInvoke?: AgentInvokeHandler): Promise<string> {
  dir = mkdtempSync(join(tmpdir(), "nimbus-ask-stream-"));
  const listenPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\nimbus-ask-stream-${randomUUID()}`
      : join(dir, "s.sock");
  server = createIpcServer({
    listenPath,
    vault: createMockVault(),
    version: "0.0.0-test",
    ...(agentInvoke === undefined ? {} : { agentInvoke }),
  });
  await server.start();
  return listenPath;
}

afterEach(async () => {
  for (const sock of openSockets.splice(0)) sock.destroy();
  await server?.stop();
  server = undefined;
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("engine.askStream", () => {
  test("is refused without an agentInvoke handler", async () => {
    const client = await declared(await boot(), "cli");
    const reply = await rpc(client, "engine.askStream", { input: "say hello" });
    expect(reply["error"]).toEqual({
      code: -32603,
      message: "No agent handler configured for engine.askStream",
    });
  });

  test("sends the handler's chunks as streamToken in order, then streamDone with its reply", async () => {
    const asked: string[] = [];
    const path = await boot(async (ctx) => {
      asked.push(ctx.input);
      ctx.sendChunk("hello ");
      ctx.sendChunk("world");
      return { reply: "hello world" };
    });
    const client = await declared(path, "cli");
    const reply = await rpc(client, "engine.askStream", { input: "say hello" });
    const { streamId } = reply["result"] as { streamId: string };
    const done = await client.next((m) => m["method"] === "engine.streamDone");
    const tokens = client.seen((m) => m["method"] === "engine.streamToken");
    expect(asked).toEqual(["say hello"]);
    expect(tokens.map((m) => m["params"])).toEqual([
      { streamId, text: "hello " },
      { streamId, text: "world" },
    ]);
    expect(done["params"]).toMatchObject({ streamId });
  });
});
