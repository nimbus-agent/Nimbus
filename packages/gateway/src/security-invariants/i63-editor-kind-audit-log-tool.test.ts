/**
 * I63, the `getAuditLog` agent tool (Phase 8.5, owner ruling 2026-12-06): the model is offered the owner's
 * recent audit rows only on a turn from an owner read kind (`cli`, `ui`, `editor`). The IPC entry decides
 * from the connection's declared kind (`AUDIT_LOG_TOOL_OFFER_BY_KIND`) and records it in the turn's request
 * context; the agent lists the tool only when that record is present, and a stale call reads no rows.
 * Driven through the real agent's per-turn listing; the IPC entries are pinned at source.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { createNimbusEngineAgent } from "../engine/agent.ts";
import { agentRequestContext } from "../engine/agent-request-context.ts";
import { LocalIndex } from "../index/local-index.ts";
import { AUDIT_LOG_TOOL_OFFER_BY_KIND } from "../ipc/_lib/owner-kinds.ts";
import { agentInvokeRequestStore, requestStoreFor } from "../ipc/server/agent-invoke-params.ts";
import type { ClientKind } from "../ipc/server/client-kind.ts";

const OFFERED: readonly ClientKind[] = ["cli", "ui", "editor"];
const WITHHELD: readonly ClientKind[] = ["unknown", "mcp", "http", "chatops", "fleet", "push"];

const indexes: LocalIndex[] = [];
afterEach(() => {
  for (const li of indexes.splice(0)) li.close();
});

function agent(): { listTools: () => Promise<Record<string, unknown>> } {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const localIndex = new LocalIndex(db);
  indexes.push(localIndex);
  return createNimbusEngineAgent({
    localIndex,
    vendor: { providerId: "openai", modelId: "gpt-4o-mini", apiKey: "sk-test-not-used" },
    egressDb: new Database(":memory:"),
    agentModel: "openai/gpt-4o-mini",
  }).agent as unknown as { listTools: () => Promise<Record<string, unknown>> };
}

function source(rel: string): string {
  return readFileSync(join(import.meta.dir, "..", ...rel.split("/")), "utf8");
}

describe("I63 getAuditLog tool offer", () => {
  test("the table offers cli, ui and editor, and withholds every other kind", () => {
    expect<string[]>([...OFFERED, ...WITHHELD].toSorted()).toEqual(
      Object.keys(AUDIT_LOG_TOOL_OFFER_BY_KIND).toSorted(),
    );
    for (const kind of OFFERED) expect(AUDIT_LOG_TOOL_OFFER_BY_KIND[kind]).toBe(true);
    for (const kind of WITHHELD) expect(AUDIT_LOG_TOOL_OFFER_BY_KIND[kind]).toBe(false);
  });

  test("the IPC request stores carry the offer for exactly the offered kinds", () => {
    for (const kind of OFFERED) {
      expect(requestStoreFor("s1", kind)).toEqual({ sessionId: "s1", auditLogToolOffered: true });
      expect(agentInvokeRequestStore({ sessionId: "s1" } as never, kind).auditLogToolOffered).toBe(
        true,
      );
    }
    for (const kind of WITHHELD) {
      expect(requestStoreFor("s1", kind)).toEqual({ sessionId: "s1" });
      expect(agentInvokeRequestStore({} as never, kind).auditLogToolOffered).toBeUndefined();
    }
  });

  test("the agent lists getAuditLog on an offered kind's turn and not on a withheld kind's", async () => {
    const a = agent();
    for (const kind of OFFERED) {
      const tools = await agentRequestContext.run(requestStoreFor(undefined, kind), () =>
        a.listTools(),
      );
      expect(Object.keys(tools)).toContain("getAuditLog");
    }
    for (const kind of WITHHELD) {
      const tools = await agentRequestContext.run(requestStoreFor(undefined, kind), () =>
        a.listTools(),
      );
      expect(Object.keys(tools)).not.toContain("getAuditLog");
    }
    expect(Object.keys(await a.listTools())).not.toContain("getAuditLog");
  });

  test("every IPC entry that runs a model turn builds its context through the kind-aware builders", () => {
    const src = source("ipc/server/inline-handlers.ts");
    const runs = [...src.matchAll(/agentRequestContext\.run\(\s*([A-Za-z]+)/g)].map((m) => m[1]);
    expect(runs).toEqual(["agentInvokeRequestStore", "requestStore", "requestStoreFor"]);
    expect(src).toContain(
      "const requestStore = requestStoreFor(sessionId, ctx.getClientKind(clientId));",
    );
    expect(src).not.toMatch(/AgentRequestContext = \{/);
  });

  test("ChatOps runs its turns in an empty context, so it is never offered the tool", () => {
    const engine = source("gateway-main/chatops-ask-engine.ts");
    const runs = [...engine.matchAll(/agentRequestContext\.run\(\s*([^,]+),/g)].map((m) => m[1]);
    expect(runs).toEqual(["{}"]);
    // The entry file binds ChatOps through that wrapper and opens no context of its own.
    const main = source("gateway-main.ts");
    expect(main).toContain("createChatOpsAskEngine((query) => ({");
    expect(main).not.toContain("agentRequestContext.run(");
  });
});
