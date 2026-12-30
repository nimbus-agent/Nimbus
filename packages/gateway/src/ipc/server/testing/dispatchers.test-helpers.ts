import { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import { LocalIndex } from "../../../index/local-index.ts";
import { createMockVault } from "../../../vault/mock.ts";
import type { StatusReaders } from "../../admin-status-rpc.ts";
import { ConsentCoordinatorImpl } from "../../consent.ts";
import { createStreamRegistry } from "../../engine-ask-stream.ts";
import type { PolicyRpcCtx } from "../../policy-rpc.ts";
import type { ClientKind } from "../client-kind.ts";
import type { ServerCtx } from "../context.ts";

export function makePolicyRpcCtx(overrides: Partial<PolicyRpcCtx> = {}): PolicyRpcCtx {
  return {
    showPolicy: () => ({
      org: "acme",
      version: 1,
      signatureValid: true,
      pendingRestart: false,
      source: "peer",
    }),
    signPolicy: () => {
      throw new Error("anchor-only");
    },
    trustPubkey: () => {},
    refetch: async () => ({ applied: true }),
    purge: async () => ({ jobId: "j1", localDeleted: 0 }),
    isAnchor: false,
    ...overrides,
  };
}

export const statusReadersFixture: StatusReaders = {
  policyState: () => ({
    org: "acme",
    version: 1,
    signatureValid: true,
    pendingRestart: false,
    source: "peer",
  }),
  peers: () => [{ peerId: "peer:aa", reachable: true }],
  connectors: () => [{ id: "github", enabled: true, blockedByPolicy: false, health: "ok" }],
  namespaces: () => [],
  audit: () => ({ chainLength: 1, lastHash: "h", appendRate1h: 0 }),
  hitl: () => ({ pendingApprovals: 0, pendingQuorum: 0 }),
  identity: () => ({ operatorValid: true }),
  syncFreshnessMs: () => 0,
};

export function makeDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return db;
}

export function makeCtx(
  overrides: Partial<ServerCtx["options"]> = {},
  callerKind: ClientKind = "unknown",
): {
  ctx: ServerCtx;
  notifications: Array<{ method: string; params: Record<string, unknown> }>;
} {
  const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
  const consentImpl = new ConsentCoordinatorImpl(() => undefined);
  const ctx: ServerCtx = {
    options: {
      listenPath: "",
      vault: createMockVault(),
      version: "test",
      ...overrides,
    },
    consentImpl,
    startedAtMs: Date.now(),
    streamRegistry: createStreamRegistry(),
    broadcastNotification: (method, params) => void notifications.push({ method, params }),
    getAgentInvokeHandler: () => undefined,
    getWorkflowRunHandler: () => undefined,
    getClientKind: () => callerKind,
  };
  return { ctx, notifications };
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupDispatchersTests() {
  const openDbs: Database[] = [];

  afterEach(() => {
    for (const db of openDbs) {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
    openDbs.length = 0;
  });

  function trackedDb(): Database {
    const db = makeDb();
    openDbs.push(db);
    return db;
  }

  return { openDbs, trackedDb };
}
