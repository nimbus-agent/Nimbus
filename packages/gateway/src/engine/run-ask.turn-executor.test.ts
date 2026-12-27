/**
 * The executor an ask turn hands the agent (`buildAskExecutor`): a real egress ledger row before a
 * dispatch (I29), no silent no-op sink, and nothing dispatched on a denial.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { Agent } from "@mastra/core/agent";

import { dbRun } from "../db/write.ts";
import { type EgressSink, makeEgressSink } from "../egress/egress-ledger.ts";
import { LocalIndex } from "../index/local-index.ts";
import { agentRequestContext, getAgentRequestUserMcpExecutor } from "./agent-request-context.ts";
import type { ToolExecutor } from "./executor.ts";
import { type RunAskParams, runAsk } from "./run-ask.ts";
import { stubConsent, stubPaths } from "./testing/run-ask-setup.test-helpers.ts";
import type { PlannedAction } from "./types.ts";

const ACTION: PlannedAction = {
  type: "mcp_notes.search",
  payload: { mcpToolId: "mcp_notes_search", input: { q: "x" } },
};

async function executorOfATurn(
  db: Database,
  egressSink: EgressSink | undefined,
  dispatched: string[],
): Promise<ToolExecutor> {
  const offered: ToolExecutor[] = [];
  const agent = {
    generate: async () => {
      const executor = getAgentRequestUserMcpExecutor();
      if (executor !== undefined) offered.push(executor);
      return { text: "agent reply" };
    },
  } as unknown as Agent;
  const params = {
    input: "what is in my notes server?",
    stream: false,
    clientId: "test-client",
    paths: stubPaths,
    consentCoordinator: stubConsent, // answers no
    localIndex: new LocalIndex(db),
    dispatcher: {
      dispatch: async (action: PlannedAction) => {
        dispatched.push(action.type);
        return { hits: [] };
      },
    },
    ...(egressSink === undefined ? {} : { egressSink }),
    userMcpWriteGrants: () => [],
    offerUserMcpTools: true,
    getTribalKbConfig: () => undefined,
    sendChunk: () => {},
    conversationalAgent: agent,
    classify: async () => ({ intent: "unknown", entities: {}, requiresHITL: false, confidence: 0 }),
  } as unknown as RunAskParams; // `egressSink` is omitted on purpose in one case below
  await agentRequestContext.run({}, () => runAsk(params));
  const executor = offered[0];
  if (executor === undefined) throw new Error("the turn offered no executor");
  return executor;
}

function seededDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  dbRun(
    db,
    "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
  );
  return db;
}

describe("the ask turn's executor", () => {
  test("a denial is recorded in the real ledger and nothing is dispatched", async () => {
    const db = seededDb();
    const dispatched: string[] = [];
    const executor = await executorOfATurn(db, makeEgressSink(db), dispatched);

    const out = await executor.execute(ACTION);

    expect(out.status).toBe("rejected");
    expect(dispatched).toEqual([]);
    const rows = db.query("SELECT result_status FROM egress_ledger").all() as {
      result_status: string;
    }[];
    expect(rows.map((r) => r.result_status)).toEqual(["blocked"]);
    db.close();
  });

  test("a turn built with no egress sink fails loudly instead of using a no-op one", async () => {
    const db = seededDb();
    const dispatched: string[] = [];
    const executor = await executorOfATurn(db, undefined, dispatched);

    await expect(executor.execute(ACTION)).rejects.toThrow();
    expect(dispatched).toEqual([]);
    db.close();
  });
});
