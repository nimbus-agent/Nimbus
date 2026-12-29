/**
 * The prompts for running code (I33) and for creating or saving a generated tool (I39, I40) over the
 * real IPC server: they reach the connections that declared `cli` or `ui` and no other, and only
 * those connections can answer them (I63).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";

import { type ExecApprovalInput, ExecConsentBroker } from "../../exec/exec-consent-broker.ts";
import { ownerPromptSend } from "../../platform/assemble/owner-prompt-send.ts";
import {
  type ToolgenApprovalInput,
  ToolgenConsentBroker,
  type ToolgenSaveApprovalInput,
  ToolgenSaveConsentBroker,
} from "../../toolgen/toolgen-consent-broker.ts";
import type { ApprovalVerdict } from "../../util/owner-prompt-timeout.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { ExecRpcCtx } from "../exec-rpc.ts";
import { LineClient, openSockets } from "../testing/server-connections.test-helpers.ts";
import type { ToolgenRpcCtx } from "../toolgen-rpc.ts";
import type { IPCServer } from "../types.ts";
import { createIpcServer } from "./server.ts";

const servers: IPCServer[] = [];
const dirs: string[] = [];
const openBrokers: Array<{ clear(): void }> = [];

afterEach(async () => {
  for (const broker of openBrokers.splice(0)) broker.clear();
  for (const sock of openSockets.splice(0)) sock.destroy();
  for (const server of servers.splice(0)) await server.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function listenPath(): string {
  if (platform() === "win32") return String.raw`\\.\pipe\nimbus-compute-prompts-` + randomUUID();
  const dir = mkdtempSync(join(tmpdir(), "nimbus-compute-prompts-"));
  dirs.push(dir);
  return join(dir, "s.sock");
}

/** A server whose three prompt brokers send the way the gateway's start binds them. */
async function boot() {
  const exec = new ExecConsentBroker();
  const create = new ToolgenConsentBroker();
  const save = new ToolgenSaveConsentBroker();
  openBrokers.push(exec, create, save);
  const path = listenPath();
  const server = createIpcServer({
    listenPath: path,
    vault: createMockVault(),
    version: "0.0.0-test",
    execRpcCtx: { consent: exec } as unknown as ExecRpcCtx,
    toolgenRpcCtx: { consent: create, saveConsent: save } as unknown as ToolgenRpcCtx,
  });
  servers.push(server);
  await server.start();
  for (const broker of [exec, create, save]) broker.setBroadcast(ownerPromptSend(server));
  return { path, exec, create, save };
}

type Booted = Awaited<ReturnType<typeof boot>>;

const PROMPTS: ReadonlyArray<{
  readonly request: string;
  readonly respond: string;
  readonly refusal: string;
  readonly raise: (b: Booted) => Promise<ApprovalVerdict>;
}> = [
  {
    request: "exec.approvalRequest",
    respond: "exec.approvalRespond",
    refusal: "ERR_EXEC_FORBIDDEN_CLIENT",
    raise: (b) => b.exec.requestVerdict({ codeBody: "1" } as ExecApprovalInput, 60_000),
  },
  {
    request: "toolgen.approvalRequest",
    respond: "toolgen.approvalRespond",
    refusal: "ERR_TOOLGEN_FORBIDDEN_CLIENT",
    raise: (b) => b.create.requestVerdict({ body: "1" } as ToolgenApprovalInput, 60_000),
  },
  {
    request: "toolgen.saveApprovalRequest",
    respond: "toolgen.saveApprovalRespond",
    refusal: "ERR_TOOLGEN_FORBIDDEN_CLIENT",
    raise: (b) => b.save.requestVerdict({ body: "1" } as ToolgenSaveApprovalInput, 60_000),
  },
];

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

describe("I63 over the real server: who sees and who answers the code and tool prompts", () => {
  test.each(PROMPTS)("$request", async ({ request, respond, refusal, raise }) => {
    const booted = await boot();
    const isPrompt = (m: Record<string, unknown>) => m["method"] === request;
    const cli = await connectAs(booted.path, "cli");
    const ui = await connectAs(booted.path, "ui");
    const others = {
      editor: await connectAs(booted.path, "editor"),
      mcp: await connectAs(booted.path, "mcp"),
      undeclared: await connectAs(booted.path, undefined),
    };

    const verdict = raise(booted);
    const shown = await cli.next(isPrompt);
    expect(await ui.next(isPrompt)).toEqual(shown);
    const requestId = (shown["params"] as { requestId: string }).requestId;

    for (const [kind, client] of Object.entries(others)) {
      // Even with the id in hand, the answer is refused and the prompt stays open.
      const reply = await rpc(client, respond, { requestId, approved: true });
      const error = reply["error"] as { code: number; message: string } | undefined;
      expect(error?.code, kind).toBe(-32000);
      expect(error?.message, kind).toStartWith(`${refusal}: `);
      // The refused reply came after the prompt was sent, so a prompt sent here would have arrived.
      expect(client.seen(isPrompt), kind).toEqual([]);
    }

    expect((await rpc(ui, respond, { requestId, approved: true }))["result"]).toEqual({
      matched: true,
    });
    expect(await verdict).toBe("approved");
    // Settled: a second answer finds nothing.
    expect((await rpc(cli, respond, { requestId, approved: true }))["result"]).toEqual({
      matched: false,
    });
  });
});
