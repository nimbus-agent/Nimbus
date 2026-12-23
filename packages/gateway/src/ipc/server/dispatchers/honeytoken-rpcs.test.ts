import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { caughtHoneytoken } from "../../../honeytoken/report.ts";
import { HoneytokenService } from "../../../honeytoken/service.ts";
import { LocalIndex } from "../../../index/local-index.ts";
import { createMockVault } from "../../../vault/mock.ts";
import type { ClientKind } from "../client-kind.ts";
import { phase4RpcSkipped, type ServerCtx } from "../context.ts";
import { tryDispatchHoneytokenRpc } from "./honeytoken-rpcs.ts";

let dir: string;
let db: Database;
let service: HoneytokenService;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-honeytoken-rpc-"));
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  service = new HoneytokenService({
    db,
    vault: createMockVault(),
    dataDir: "",
    git: async () => 1,
  });
  await service.start();
});
afterEach(() => {
  service.stop();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function ctxOf(kind: ClientKind, approved = true, served: HoneytokenService | undefined = service) {
  const answer = async () => ({ approved, typed: "", answerSource: "human" as const });
  return {
    consentImpl: {
      requestConsent: answer,
      requestConfirmedConsent: answer,
      rejectAllPending: () => {},
      pendingCount: () => 0,
    },
    options: { localIndex: new LocalIndex(db), honeytokens: served },
    getClientKind: () => kind,
  } as unknown as ServerCtx;
}
const call = (ctx: ServerCtx, method: string, params: unknown = {}) =>
  tryDispatchHoneytokenRpc(ctx, method, params, "c");

test("another namespace, an unknown method and a gateway without the service are not answered", async () => {
  expect(await call(ctxOf("cli"), "guard.status")).toBe(phase4RpcSkipped);
  expect(await call(ctxOf("cli"), "honeytoken.nope")).toBe(phase4RpcSkipped);
  const bare = { ...ctxOf("cli"), options: {} } as ServerCtx;
  expect(await call(bare, "honeytoken.list")).toBe(phase4RpcSkipped);
});

test("the kind of the connection decides, and a refusal keeps its code", async () => {
  expect(await call(ctxOf("cli"), "honeytoken.list")).toMatchObject({ honeytokens: [] });
  await expect(call(ctxOf("mcp"), "honeytoken.list")).rejects.toMatchObject({
    rpcCode: -32000,
    message: expect.stringContaining("ERR_HONEYTOKEN_FORBIDDEN_CLIENT"),
  });
  await expect(call(ctxOf("cli"), "honeytoken.remove", {})).rejects.toMatchObject({
    rpcCode: -32602,
  });
});

test("an error that is not its own passes through unchanged", async () => {
  service.list = () => {
    throw new Error("index closed");
  };
  await expect(call(ctxOf("cli"), "honeytoken.list")).rejects.toThrow(/^index closed$/);
});

test("ending an alert waits for the person on this connection", async () => {
  const file = join(dir, ".env");
  await service.plant(file, ["github"]);
  const value = readFileSync(file, "utf8").trim().split("=")[1] ?? "";
  expect(caughtHoneytoken(value, "index", "jira")).toBe(true);
  const [alert] = service.alerts(false);
  if (alert === undefined) throw new Error("no alert was raised");
  const params = { alertId: alert.id };
  expect(await call(ctxOf("cli", false), "honeytoken.ack", params)).toMatchObject({
    acknowledged: false,
  });
  expect(service.alerts(false)).toHaveLength(1);
  expect(await call(ctxOf("cli"), "honeytoken.ack", params)).toEqual({ acknowledged: true });
  expect(service.alerts(false)).toEqual([]);
});
