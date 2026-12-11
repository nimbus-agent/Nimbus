/**
 * The `getAuditLog` agent tool (`engine/audit-log-tool.ts`), through the real agent's per-turn tool
 * listing: offered only on a turn whose request context carries `auditLogToolOffered: true` (I63, Phase
 * 8.5), redacting `actionJson` there, and returning no rows to a stale call outside such a turn.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { appendAuditEntry } from "../db/audit-chain.ts";
import { LocalIndex } from "../index/local-index.ts";
import { createNimbusEngineAgent } from "./agent.ts";
import { type AgentRequestContext, agentRequestContext } from "./agent-request-context.ts";

const TEST_VENDOR = { providerId: "openai", modelId: "gpt-4o-mini", apiKey: "sk-test-not-used" };
const TEST_EGRESS_DB = new Database(":memory:");

type ToolExecute = (input: unknown, ctx?: unknown) => Promise<string>;
type ToolMap = Record<string, { execute: ToolExecute }>;

const indexes: LocalIndex[] = [];
afterEach(() => {
  for (const li of indexes.splice(0)) li.close();
});

function freshIndex(): { db: Database; localIndex: LocalIndex } {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const localIndex = new LocalIndex(db);
  indexes.push(localIndex);
  return { db, localIndex };
}

function agentFor(localIndex: LocalIndex): unknown {
  return createNimbusEngineAgent({
    localIndex,
    vendor: TEST_VENDOR,
    egressDb: TEST_EGRESS_DB,
    agentModel: "openai/gpt-4o-mini",
  }).agent;
}

async function listTools(agent: unknown): Promise<ToolMap> {
  return await (agent as { listTools: () => Promise<ToolMap> }).listTools();
}

const OWNER: AgentRequestContext = { auditLogToolOffered: true };

/** Runs `fn` as an owner turn (the IPC entry offered the tool). */
function asOwner<T>(fn: () => Promise<T>): Promise<T> {
  return agentRequestContext.run({ ...OWNER }, fn);
}

/** The owner turn's `getAuditLog`, called with `input`; the envelope's payload. */
async function ownerCall(agent: unknown, input: unknown): Promise<unknown> {
  return await asOwner(async () => {
    const tool = (await listTools(agent))["getAuditLog"];
    if (tool === undefined) throw new Error("getAuditLog not offered on an owner turn");
    const body = await tool.execute(input);
    const m = /^<tool_output service="audit" tool="getAuditLog">([\s\S]*)<\/tool_output>$/.exec(
      body,
    );
    if (m === null) throw new Error(`Not a getAuditLog envelope: ${body.slice(0, 120)}`);
    return JSON.parse(m[1] ?? "null") as unknown;
  });
}

describe("getAuditLog: the offer (I63)", () => {
  test("listed on an owner turn, and not outside a turn or on a turn without the offer", async () => {
    const agent = agentFor(freshIndex().localIndex);
    expect(Object.keys(await asOwner(() => listTools(agent)))).toContain("getAuditLog");
    expect(Object.keys(await listTools(agent))).not.toContain("getAuditLog");
    const plain = await agentRequestContext.run({ sessionId: "s1" }, () => listTools(agent));
    expect(Object.keys(plain)).not.toContain("getAuditLog");
    expect(Object.keys(plain)).toContain("searchLocalIndex");
  });

  test("a stale call outside an owner turn reads no rows", async () => {
    const { db, localIndex } = freshIndex();
    appendAuditEntry(db, {
      actionType: "test.private",
      hitlStatus: "approved",
      actionJson: JSON.stringify({ note: "owner-only" }),
      timestamp: Date.now(),
    });
    const agent = agentFor(localIndex);
    const tool = await asOwner(async () => (await listTools(agent))["getAuditLog"]);
    const body = await agentRequestContext.run({ sessionId: "s1" }, () => tool!.execute({}));
    expect(body).toContain('"entries":[]');
    expect(body).not.toContain("owner-only");
  });
});

describe("getAuditLog on an owner turn", () => {
  test("non-object input uses default limit and returns entries", async () => {
    const { db, localIndex } = freshIndex();
    appendAuditEntry(db, {
      actionType: "test.simple",
      hitlStatus: "not_required",
      actionJson: JSON.stringify({ note: "ok" }),
      timestamp: Date.now(),
    });
    const p = (await ownerCall(agentFor(localIndex), null)) as { entries: unknown[] };
    expect(p.entries).toHaveLength(1);
  });

  test("limit clamps high (1000) and low (1)", async () => {
    const { db, localIndex } = freshIndex();
    const ts = Date.now();
    for (let i = 0; i < 3; i++) {
      appendAuditEntry(db, {
        actionType: "test.row",
        hitlStatus: "not_required",
        actionJson: JSON.stringify({ i }),
        timestamp: ts + i,
      });
    }
    const agent = agentFor(localIndex);
    const high = (await ownerCall(agent, { limit: 9999 })) as { entries: unknown[] };
    expect(high.entries).toHaveLength(3);
    const low = (await ownerCall(agent, { limit: 0 })) as { entries: unknown[] };
    expect(low.entries).toHaveLength(1);
  });

  test("redacts sensitive keys in persisted action_json", async () => {
    const { db, localIndex } = freshIndex();
    appendAuditEntry(db, {
      actionType: "test.creds",
      hitlStatus: "approved",
      actionJson: JSON.stringify({ token: "secret-VALUE", nested: { password: "xyz" } }),
      timestamp: Date.now(),
    });
    const p = (await ownerCall(agentFor(localIndex), { limit: 10 })) as {
      entries: Array<{ actionJson: string }>;
    };
    expect(p.entries[0]?.actionJson).not.toContain("secret-VALUE");
    expect(p.entries[0]?.actionJson).toContain("[REDACTED]");
  });

  test("malformed action_json falls back to redacting the raw string", async () => {
    const { db, localIndex } = freshIndex();
    appendAuditEntry(db, {
      actionType: "test.bad",
      hitlStatus: "not_required",
      actionJson: "not-json-at-all",
      timestamp: Date.now(),
    });
    const p = (await ownerCall(agentFor(localIndex), { limit: 1 })) as {
      entries: Array<{ actionJson: string }>;
    };
    expect(p.entries[0]?.actionJson).toContain("not-json-at-all");
  });
});
