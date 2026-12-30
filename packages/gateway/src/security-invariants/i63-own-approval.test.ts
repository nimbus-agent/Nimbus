/**
 * I63: a program that declared `mcp` cannot approve its own request, nor call what the MCP server does not.
 * Over the real IPC server (a unix socket on POSIX, a named pipe on Windows).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { CONSENT_ANSWER_BY_KIND } from "../ipc/_lib/owner-kinds.ts";
import { ConsentCoordinatorImpl, MAY_NOT_APPROVE_REASON } from "../ipc/consent.ts";
import type { ClientKind } from "../ipc/server/client-kind.ts";
import { createKindPolicy, MCP_METHODS } from "../ipc/server/kind-policy.ts";
import { createIpcServer } from "../ipc/server/server.ts";
import { LineClient, openSockets } from "../ipc/testing/server-connections.test-helpers.ts";
import type { IPCServer } from "../ipc/types.ts";
import { createMockVault } from "../vault/mock.ts";

const servers: IPCServer[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const sock of openSockets.splice(0)) sock.destroy();
  for (const server of servers.splice(0)) await server.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function boot(): Promise<{ server: IPCServer; path: string }> {
  let path = String.raw`\\.\pipe\nimbus-own-approval-` + randomUUID();
  if (platform() !== "win32") {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-own-"));
    dirs.push(dir);
    path = join(dir, "s.sock");
  }
  const server = createIpcServer({ listenPath: path, vault: createMockVault(), version: "0.0.0" });
  servers.push(server);
  await server.start();
  return { server, path };
}

async function connectAs(kind: string): Promise<LineClient> {
  const client = await LineClient.connect((await boot()).path);
  await errorOf(client, "session.declareKind", { kind });
  return client;
}

async function errorOf(client: LineClient, method: string, params: unknown): Promise<string> {
  const id = randomUUID();
  client.send({ jsonrpc: "2.0", id, method, params });
  return JSON.stringify((await client.next((m) => m["id"] === id))["error"] ?? null);
}

describe("I63: an mcp connection over the real server", () => {
  test("is refused every method the MCP server does not use, the answer to a question included", async () => {
    const mcp = await connectAs("mcp");
    for (const method of [
      "consent.respond",
      "connector.remove",
      "connector.pause",
      "workflow.delete",
      "engine.askStream",
      "agent.invoke",
      "vault.get",
      "session.prove",
      "no.such.method",
    ]) {
      expect(await errorOf(mcp, method, {}), method).toContain("ERR_MCP_FORBIDDEN_METHOD");
    }
  });

  test("that declares its kind only after it was asked gets its question refused at once", async () => {
    const { server, path } = await boot();
    server.setAgentInvokeHandler(async (ctx) => {
      const ask = server.consent.requestConsent(ctx.clientId, { requestId: "r1", prompt: "p" });
      return { reply: String(await ask.catch((e: unknown) => (e as Error).message)) };
    });
    const client = await LineClient.connect(path);
    client.send({ jsonrpc: "2.0", id: "ask", method: "agent.invoke", params: { input: "hi" } });
    await client.next((m) => m["method"] === "consent.request");
    expect(await errorOf(client, "session.declareKind", { kind: "mcp" })).toBe("null");
    const reply = await client.next((m) => m["id"] === "ask");
    expect(reply["result"]).toMatchObject({ reply: MAY_NOT_APPROVE_REASON });
    expect(server.consent.pendingCount()).toBe(0);
  });

  test("still reaches what the MCP server uses", async () => {
    const mcp = await connectAs("mcp");
    for (const method of [...MCP_METHODS, "agents.whyPeek"]) {
      const error = await errorOf(mcp, method, {});
      expect(error, method).not.toContain("ERR_MCP_FORBIDDEN_METHOD");
    }
  });

  test("editor, cli and an undeclared connection may answer: an unknown id is what stops them here", async () => {
    for (const kind of ["editor", "cli", "ui", "something"]) {
      const error = await errorOf(await connectAs(kind), "consent.respond", {
        requestId: "x",
        approved: true,
      });
      expect(error, kind).toContain("Unknown or foreign consent request");
    }
  });
});

describe("I63: who is asked and who may answer", () => {
  function setup(kind: ClientKind) {
    const state = { kind };
    const sent: unknown[] = [];
    const log: string[] = [];
    const policy = createKindPolicy(
      () => state.kind,
      (line) => log.push(line),
    );
    const c = new ConsentCoordinatorImpl(() => (n) => sent.push(n), 60_000, policy.mayAnswer);
    const ask = () => c.requestConsent("a", { requestId: "r1", prompt: "remove github?" });
    return { state, sent, log, policy, c, ask };
  }

  test("the kinds that may answer", () => {
    const may = Object.entries(CONSENT_ANSWER_BY_KIND).filter(([, yes]) => yes);
    expect(may.map(([kind]) => kind).sort()).toEqual(["cli", "editor", "ui", "unknown"]);
  });

  test("a kind that may not answer is never asked, and the reason is recorded", async () => {
    const { c, ask, sent } = setup("mcp");
    const refused = await ask().catch((e: unknown) => e);
    expect(refused).toMatchObject({ hitlAuditReason: MAY_NOT_APPROVE_REASON });
    expect(sent).toEqual([]);
    expect(c.pendingCount()).toBe(0);
  });

  test("one that declares its kind after the question cannot approve, and nothing is left waiting", async () => {
    const { state, c, ask } = setup("unknown");
    const answer = ask().catch((e: unknown) => e);
    state.kind = "mcp";
    const error = c.handleRespond("a", { requestId: "r1", approved: true });
    expect(error?.message).toStartWith("ERR_CONSENT_FORBIDDEN_CLIENT: ");
    expect(await answer).toMatchObject({ hitlAuditReason: MAY_NOT_APPROVE_REASON });
    expect(c.pendingCount()).toBe(0);
  });

  test("an undeclared program may still answer, with one line in the log per connection", async () => {
    const { c, ask, log, policy } = setup("unknown");
    const answer = ask();
    expect(c.handleRespond("a", { requestId: "r1", approved: true })).toBeNull();
    expect((await answer).approved).toBe(true);
    expect(log).toHaveLength(1);
    policy.forget("a");
    policy.mayAnswer("a");
    expect(log).toHaveLength(2);
  });
});
