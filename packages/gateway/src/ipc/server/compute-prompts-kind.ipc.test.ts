/**
 * The prompts for running code (I33) and for creating or saving a generated tool (I39, I40) over the
 * real IPC server: they reach the connections that declared `cli` or `ui` and no other, and only
 * those connections can answer them (I63).
 */
import { afterEach, describe, test } from "bun:test";
import { rmSync } from "node:fs";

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
import {
  expectOnlyTheOwnerAnswers,
  type OwnerPrompt,
  ownListenPath,
} from "../testing/owner-prompts.test-helpers.ts";
import { openSockets } from "../testing/server-connections.test-helpers.ts";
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

/** A server whose three prompt brokers send the way the gateway's start binds them. */
async function boot() {
  const exec = new ExecConsentBroker();
  const create = new ToolgenConsentBroker();
  const save = new ToolgenSaveConsentBroker();
  openBrokers.push(exec, create, save);
  const path = ownListenPath(dirs);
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

const PROMPTS: ReadonlyArray<
  Omit<OwnerPrompt, "raise"> & { readonly raise: (b: Booted) => Promise<ApprovalVerdict> }
> = [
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

describe("I63 over the real server: who sees and who answers the code and tool prompts", () => {
  test.each(PROMPTS)("$request", async (prompt) => {
    const booted = await boot();
    await expectOnlyTheOwnerAnswers(booted.path, { ...prompt, raise: () => prompt.raise(booted) });
  });
});
