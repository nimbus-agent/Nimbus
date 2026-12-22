import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { resolve } from "node:path";
import { LocalIndex } from "../../index/local-index.ts";
import { createMockVault } from "../../vault/mock.ts";
import { ConsentCoordinatorImpl } from "../consent.ts";
import { createStreamRegistry } from "../engine-ask-stream.ts";
import type { ServerCtx } from "./context.ts";
import { tryDispatchTourRpc } from "./dispatchers.ts";

// `tour.plan`'s refusal carries `data.code` so a caller can tell "this folder is not a configured
// root" from a malformed parameter. The local-surface dispatcher used to rebuild the error from
// code and message alone, which dropped the token on the way out.

const dbs: Database[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function ctxWithIndex(): ServerCtx {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  dbs.push(db);
  return {
    options: {
      listenPath: "",
      vault: createMockVault(),
      version: "test",
      localIndex: new LocalIndex(db),
    },
    consentImpl: new ConsentCoordinatorImpl(() => undefined),
    startedAtMs: Date.now(),
    streamRegistry: createStreamRegistry(),
    broadcastNotification: () => {},
    getAgentInvokeHandler: () => undefined,
    getWorkflowRunHandler: () => undefined,
    getClientKind: () => "unknown",
  };
}

test("a tour refusal's data reaches the RPC error (ERR_TOUR_ROOT_NOT_CONFIGURED)", async () => {
  await expect(
    tryDispatchTourRpc(ctxWithIndex(), "tour.plan", { root: resolve("/definitely/not/a/root") }),
  ).rejects.toMatchObject({ rpcCode: -32602, rpcData: { code: "ERR_TOUR_ROOT_NOT_CONFIGURED" } });
});
