import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect } from "bun:test";
import { NULL_EGRESS_SINK } from "../../egress/egress-ledger.ts";
import { NO_POLICY_OVERLAY, ToolExecutor } from "../../engine/executor.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { createMockVault } from "../../vault/mock.ts";
import { ConnectorRpcError, dispatchConnectorRpc } from "../connector-rpc.ts";

export type Policy = { capabilitiesDisabled: ReadonlySet<string> };
export const OPEN: Policy = { capabilitiesDisabled: new Set<string>() };

export async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ConnectorRpcError);
    return (e as ConnectorRpcError).message;
  }
  throw new Error("expected a refusal");
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupConnectorRpcModelWritesTests() {
  let db: Database;

  let localIndex: LocalIndex;

  beforeEach(() => {
    db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    localIndex = new LocalIndex(db);
  });

  afterEach(() => db.close());

  function executor(approve: boolean, prompts: string[] = []): ToolExecutor {
    return new ToolExecutor(
      {
        requestApproval: async (prompt: string) => {
          prompts.push(prompt);
          return { approved: approve, answerSource: "human" as const };
        },
      },
      localIndex,
      { dispatch: async () => ({}) },
      undefined,
      NULL_EGRESS_SINK,
      NO_POLICY_OVERLAY,
    );
  }

  async function call(
    method: string,
    params: unknown,
    opts: { policy?: () => Policy | undefined; exec?: ToolExecutor } = {},
  ): Promise<unknown> {
    const r = await dispatchConnectorRpc({
      method,
      params,
      vault: createMockVault(),
      localIndex,
      openUrl: async () => {},
      syncScheduler: undefined,
      getEnforcedPolicy: (opts.policy ?? (() => OPEN)) as never,
      ...(opts.exec === undefined ? {} : { toolExecutor: opts.exec }),
    });
    if (r.kind !== "hit") throw new Error("miss");
    return r.value;
  }

  return {
    get db() {
      return db;
    },
    get localIndex() {
      return localIndex;
    },
    executor,
    call,
  };
}
