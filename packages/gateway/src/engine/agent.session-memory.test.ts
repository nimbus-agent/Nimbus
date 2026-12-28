import { describe, expect, test } from "bun:test";
import type { SessionChunk, SessionMemoryStore } from "../memory/session-memory-store.ts";
import { createNimbusEngineAgent } from "./agent.ts";
import { agentRequestContext } from "./agent-request-context.ts";
import {
  fakeMemoryStore,
  getTool,
  parseEnvelope,
  setupAgentTests,
  TEST_EGRESS_DB,
  TEST_VENDOR,
} from "./testing/agent.test-helpers.ts";

const { freshIndex } = setupAgentTests();

describe("session-memory tools", () => {
  test("recall/append tools are not exposed without a store", async () => {
    const { localIndex } = freshIndex();
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
    });
    await expect(getTool(agent, "recallSessionMemory")).rejects.toThrow(/not exposed/);
    await expect(getTool(agent, "appendSessionMemory")).rejects.toThrow(/not exposed/);
  });

  test("recallSessionMemory: missing sessionId both in input and context returns error", async () => {
    const { localIndex } = freshIndex();
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
      sessionMemoryStore: fakeMemoryStore(),
    });
    const tool = await getTool(agent, "recallSessionMemory");
    const env = parseEnvelope(await tool.execute({ query: "hello" }));
    expect((env.payload as { error?: string }).error).toContain("No sessionId");
  });

  test("recallSessionMemory: empty query returns error", async () => {
    const { localIndex } = freshIndex();
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
      sessionMemoryStore: fakeMemoryStore(),
    });
    const tool = await getTool(agent, "recallSessionMemory");
    await agentRequestContext.run({ sessionId: "sess-x" }, async () => {
      const env = parseEnvelope(await tool.execute({ query: "" }));
      expect((env.payload as { error?: string }).error).toContain("non-empty");
    });
  });

  test("recallSessionMemory: returns recalled chunks via AsyncLocalStorage sessionId", async () => {
    const { localIndex } = freshIndex();
    const store = fakeMemoryStore();
    await store.append({
      sessionId: "sess-A",
      text: "hello world",
      role: "user",
      createdAt: Date.now(),
    });
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
      sessionMemoryStore: store,
    });
    const tool = await getTool(agent, "recallSessionMemory");
    await agentRequestContext.run({ sessionId: "sess-A" }, async () => {
      const env = parseEnvelope(await tool.execute({ query: "hello" }));
      const p = env.payload as { chunks: unknown[] };
      expect(Array.isArray(p.chunks)).toBe(true);
      expect(p.chunks).toHaveLength(1);
    });
  });

  test("recallSessionMemory: topK clamps high (32) and low (1); non-number → 8", async () => {
    const { localIndex } = freshIndex();
    const recalls: Array<{ sid: string; q: string; k: number }> = [];
    const store: SessionMemoryStore = {
      append: async () => undefined,
      recall: async (sid: string, q: string, k: number) => {
        recalls.push({ sid, q, k });
        return [];
      },
    } as unknown as SessionMemoryStore;
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
      sessionMemoryStore: store,
    });
    const tool = await getTool(agent, "recallSessionMemory");
    await agentRequestContext.run({ sessionId: "sess-X" }, async () => {
      await tool.execute({ query: "x", topK: 9999 });
      await tool.execute({ query: "x", topK: 0 });
      await tool.execute({ query: "x", topK: "many" });
    });
    expect(recalls[0]?.k).toBe(32);
    expect(recalls[1]?.k).toBe(1);
    expect(recalls[2]?.k).toBe(8);
  });

  test("appendSessionMemory: missing text returns error", async () => {
    const { localIndex } = freshIndex();
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
      sessionMemoryStore: fakeMemoryStore(),
    });
    const tool = await getTool(agent, "appendSessionMemory");
    await agentRequestContext.run({ sessionId: "sess-Y" }, async () => {
      const env = parseEnvelope(await tool.execute({ role: "user", text: "" }));
      expect((env.payload as { error?: string }).error).toContain("non-empty");
    });
  });

  test("appendSessionMemory: invalid role returns error", async () => {
    const { localIndex } = freshIndex();
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
      sessionMemoryStore: fakeMemoryStore(),
    });
    const tool = await getTool(agent, "appendSessionMemory");
    await agentRequestContext.run({ sessionId: "sess-Y" }, async () => {
      const env = parseEnvelope(await tool.execute({ role: "system", text: "hi" }));
      expect((env.payload as { error?: string }).error).toContain("role must be");
    });
  });

  test("appendSessionMemory: missing sessionId returns error", async () => {
    const { localIndex } = freshIndex();
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
      sessionMemoryStore: fakeMemoryStore(),
    });
    const tool = await getTool(agent, "appendSessionMemory");
    const env = parseEnvelope(await tool.execute({ role: "user", text: "hi" }));
    expect((env.payload as { error?: string }).error).toContain("No sessionId");
  });

  test("appendSessionMemory: happy path returns {ok:true} and records the chunk", async () => {
    const { localIndex } = freshIndex();
    const appended: SessionChunk[] = [];
    const store: SessionMemoryStore = {
      append: async (entry: SessionChunk) => {
        appended.push(entry);
      },
      recall: async () => [],
    } as unknown as SessionMemoryStore;
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
      sessionMemoryStore: store,
    });
    const tool = await getTool(agent, "appendSessionMemory");
    await agentRequestContext.run({ sessionId: "sess-Z" }, async () => {
      const env = parseEnvelope(await tool.execute({ role: "assistant", text: "  hi  " }));
      expect((env.payload as { ok?: boolean }).ok).toBe(true);
    });
    expect(appended).toHaveLength(1);
    expect(appended[0]?.sessionId).toBe("sess-Z");
    expect(appended[0]?.text).toBe("hi");
    expect(appended[0]?.role).toBe("assistant");
  });

  test("appendSessionMemory: explicit sessionId in input overrides context", async () => {
    const { localIndex } = freshIndex();
    const appended: SessionChunk[] = [];
    const store: SessionMemoryStore = {
      append: async (entry: SessionChunk) => {
        appended.push(entry);
      },
      recall: async () => [],
    } as unknown as SessionMemoryStore;
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
      sessionMemoryStore: store,
    });
    const tool = await getTool(agent, "appendSessionMemory");
    const env = parseEnvelope(
      await tool.execute({ sessionId: "explicit-sess", role: "tool", text: "note" }),
    );
    expect((env.payload as { ok?: boolean }).ok).toBe(true);
    expect(appended[0]?.sessionId).toBe("explicit-sess");
  });
});
