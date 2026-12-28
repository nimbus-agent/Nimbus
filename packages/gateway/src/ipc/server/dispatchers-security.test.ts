/**
 * `tryDispatchSecurityRpc` (moved out of `dispatchers-coverage.test.ts` when the dispatcher gained the
 * caller's connection id): the security handler's branches, reached from a `cli` connection. The
 * owner-only gate and the unicast are in `security-scan-owner.test.ts` and its `.ipc.test.ts`.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalIndex } from "../../index/local-index.ts";
import { createMockVault } from "../../vault/mock.ts";
import { ConsentCoordinatorImpl } from "../consent.ts";
import { createStreamRegistry } from "../engine-ask-stream.ts";
import { awaitSecurityScanJob, SecurityRpcError } from "../security-rpc.ts";
import { phase4RpcSkipped, type ServerCtx } from "./context.ts";
import { tryDispatchSecurityRpc } from "./dispatchers/core-rpcs.ts";
import { RpcMethodError } from "./rpc-error.ts";

const openDbs: Database[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
});

function trackedDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  openDbs.push(db);
  return db;
}

function makeCtx(overrides: Partial<ServerCtx["options"]> = {}): ServerCtx {
  return {
    options: { listenPath: "", vault: createMockVault(), version: "test", ...overrides },
    consentImpl: new ConsentCoordinatorImpl(() => undefined),
    startedAtMs: Date.now(),
    streamRegistry: createStreamRegistry(),
    broadcastNotification: () => {},
    getAgentInvokeHandler: () => undefined,
    getWorkflowRunHandler: () => undefined,
    getClientKind: () => "cli",
  };
}

// ---------------------------------------------------------------------------
// Security RPC — full body coverage
// ---------------------------------------------------------------------------
describe("tryDispatchSecurityRpc", () => {
  test("security.scan with localIndex and no configDir succeeds (configDir undefined spread → {})", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const ctx = makeCtx({ localIndex });
    // security.scan starts a long-running job and returns { jobId }
    const out = (await tryDispatchSecurityRpc(ctx, "security.scan", {}, "c1")) as Record<
      string,
      unknown
    >;
    expect(out).toBeDefined();
    expect(typeof out["jobId"]).toBe("string");
  });

  test("security.scan with localIndex and configDir (configDir spread hit)", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-sec-"));
    const ctx = makeCtx({ localIndex, configDir: tmp });
    const out = (await tryDispatchSecurityRpc(ctx, "security.scan", {}, "c1")) as Record<
      string,
      unknown
    >;
    expect(typeof out["jobId"]).toBe("string");
  });

  test("security.scanCancel stops a running scan, only for the connection that started it", async () => {
    const ctx = makeCtx({ localIndex: new LocalIndex(trackedDb()) });
    const cancel = (jobId: string, clientId: string): Promise<unknown> =>
      tryDispatchSecurityRpc(ctx, "security.scanCancel", { jobId }, clientId);
    const started = await tryDispatchSecurityRpc(ctx, "security.scan", {}, "c1");
    const { jobId } = started as { jobId: string };
    expect(await cancel("nope", "c1")).toEqual({ cancelled: false });
    expect(await cancel(jobId, "c2")).toEqual({ cancelled: false });
    expect(await cancel(jobId, "c1")).toEqual({ cancelled: true });
    await awaitSecurityScanJob(jobId);
  });

  test("SecurityRpcError from inner dispatch is remapped to RpcMethodError", async () => {
    // Use a fake localIndex that throws SecurityRpcError from getDatabase()
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const ctx = makeCtx({ localIndex });
    // Provide params that make security-rpc throw a SecurityRpcError
    // Passing an invalid service param that produces SecurityRpcError
    const badCtx = {
      ...ctx,
      options: {
        ...ctx.options,
        localIndex: {
          getDatabase(): Database {
            throw new SecurityRpcError(-32602, "fake security error");
          },
        } as unknown as LocalIndex,
      },
    };
    let caught: unknown;
    try {
      await tryDispatchSecurityRpc(badCtx, "security.scan", {}, "c1");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RpcMethodError);
    if (caught instanceof RpcMethodError) {
      expect(caught.rpcCode).toBe(-32602);
    }
  });

  test("skips when method is security.scan but localIndex is undefined", async () => {
    const ctx = makeCtx();
    const out = await tryDispatchSecurityRpc(ctx, "security.scan", {}, "c1");
    expect(out).toBe(phase4RpcSkipped);
  });
});
