import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import type { EmbeddingReadiness } from "../../../embedding/embedding-readiness.ts";
import { LocalIndex } from "../../../index/local-index.ts";
import { createMockVault } from "../../../vault/mock.ts";
import { ConsentCoordinatorImpl } from "../../consent.ts";
import { createStreamRegistry } from "../../engine-ask-stream.ts";
import type { ClientSession } from "../../session.ts";
import type { ClientKind } from "../client-kind.ts";
import type { ServerCtx } from "../context.ts";

interface CtxOpts {
  localIndex?: LocalIndex;
  agentInvokeHandler?: (ctx: unknown) => Promise<{ reply: string }>;
  workflowRunHandler?: (ctx: unknown) => Promise<unknown>;
  getEmbeddingStatus?: () => Record<string, unknown>;
  embeddingReadiness?: () => EmbeddingReadiness;
  clientKind?: ClientKind;
}

export function readiness(over: Partial<EmbeddingReadiness> = {}): EmbeddingReadiness {
  return {
    state: "ready",
    elapsedMs: 0,
    model: "all-MiniLM-L6-v2",
    dims: 384,
    download: null,
    reason: null,
    ...over,
  };
}

export function makeCtx(opts: CtxOpts = {}): ServerCtx {
  const ctx: ServerCtx = {
    options: {
      listenPath: "",
      vault: createMockVault(),
      version: "0.0.0-test",
      ...(opts.localIndex === undefined ? {} : { localIndex: opts.localIndex }),
      ...(opts.getEmbeddingStatus === undefined
        ? {}
        : { getEmbeddingStatus: opts.getEmbeddingStatus }),
      ...(opts.embeddingReadiness === undefined
        ? {}
        : { embeddingReadiness: opts.embeddingReadiness }),
    },
    consentImpl: new ConsentCoordinatorImpl(() => undefined),
    startedAtMs: Date.now() - 5_000,
    streamRegistry: createStreamRegistry(),
    broadcastNotification: () => {},
    getAgentInvokeHandler: () => opts.agentInvokeHandler,
    getWorkflowRunHandler: () => opts.workflowRunHandler as never,
    getClientKind: () => opts.clientKind ?? "unknown",
  };
  return ctx;
}

export function makeSession(): { session: ClientSession; notifications: Array<unknown> } {
  const notifications: Array<unknown> = [];
  const session = {
    writeNotification(n: unknown): void {
      notifications.push(n);
    },
  } as unknown as ClientSession;
  return { session, notifications };
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupInlineHandlersTests() {
  let db: Database | undefined;

  beforeEach(() => {
    db = undefined;
  });

  afterEach(() => {
    if (db !== undefined) {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
  });

  function makeIndex(): LocalIndex {
    db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    return new LocalIndex(db);
  }

  return { makeIndex };
}
