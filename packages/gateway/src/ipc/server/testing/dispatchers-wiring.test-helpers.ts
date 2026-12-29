import type { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSeededInMemoryDb } from "../../../../test/helpers/migrated-db-seed.ts";
import { CURRENT_SCHEMA_VERSION, LocalIndex } from "../../../index/local-index.ts";
import { createMockVault } from "../../../vault/mock.ts";
import { ConsentCoordinatorImpl } from "../../consent.ts";
import { createStreamRegistry } from "../../engine-ask-stream.ts";
import type { ClientKind } from "../client-kind.ts";
import type { ServerCtx } from "../context.ts";
import type { CreateIpcServerOptions } from "../options.ts";
import { RpcMethodError } from "../rpc-error.ts";

type OwnerAnswer = "disconnected" | "approve" | "deny";

function consentFor(answer: OwnerAnswer): ConsentCoordinatorImpl {
  if (answer === "disconnected") return new ConsentCoordinatorImpl(() => undefined);
  const impl: ConsentCoordinatorImpl = new ConsentCoordinatorImpl((clientId) => (notification) => {
    const params = notification.params as Record<string, unknown> | undefined;
    const requestId = params?.["requestId"];
    if (typeof requestId !== "string") throw new Error("consent.request without a requestId");
    queueMicrotask(() => {
      impl.handleRespond(clientId, { requestId, approved: answer === "approve" });
    });
  });
  return impl;
}

export type Broadcast = { readonly method: string; readonly params: Record<string, unknown> };

export function harness(
  overrides: Partial<CreateIpcServerOptions> = {},
  answer: OwnerAnswer = "disconnected",
  callerKind: ClientKind = "unknown",
): { ctx: ServerCtx; broadcasts: Broadcast[] } {
  const broadcasts: Broadcast[] = [];
  const ctx: ServerCtx = {
    options: { listenPath: "", vault: createMockVault(), version: "test", ...overrides },
    consentImpl: consentFor(answer),
    startedAtMs: Date.now(),
    streamRegistry: createStreamRegistry(),
    broadcastNotification: (method, params) => void broadcasts.push({ method, params }),
    getAgentInvokeHandler: () => undefined,
    getWorkflowRunHandler: () => undefined,
    getClientKind: () => callerKind,
  };
  return { ctx, broadcasts };
}

export async function rpcErrorOf(pending: Promise<unknown>): Promise<RpcMethodError> {
  try {
    await pending;
  } catch (e) {
    if (e instanceof RpcMethodError) return e;
    throw e;
  }
  throw new Error("expected the dispatch to reject with an RpcMethodError");
}

export function auditRows(
  db: Database,
  likePattern: string,
): Array<{ action_type: string; hitl_status: string }> {
  return db
    .query<{ action_type: string; hitl_status: string }, [string]>(
      "SELECT action_type, hitl_status FROM audit_log WHERE action_type LIKE ? ORDER BY id",
    )
    .all(likePattern);
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupDispatchersWiringTests() {
  // ---------------------------------------------------------------------------
  // Harness
  // ---------------------------------------------------------------------------
  const openDbs: Database[] = [];

  const tempDirs: string[] = [];

  const peerListeners: Array<{ stop(closeActiveConnections?: boolean): void }> = [];

  afterEach(() => {
    for (const listener of peerListeners.splice(0)) listener.stop(true);
    for (const db of openDbs.splice(0)) db.close();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function freshIndex(): LocalIndex {
    const db = openSeededInMemoryDb(CURRENT_SCHEMA_VERSION);
    openDbs.push(db);
    return new LocalIndex(db);
  }

  function tempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  return { peerListeners, freshIndex, tempDir };
}
