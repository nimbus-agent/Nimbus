import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import type { Agent } from "@mastra/core/agent";

import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { LocalIndex } from "../index/local-index.ts";
import { AskStoppedError, throwIfAskStopped } from "../llm/ask-stopped.ts";
import { LlamaCppProvider } from "../llm/llamacpp-provider.ts";
import { OllamaProvider } from "../llm/ollama-provider.ts";
import { LlmRouter } from "../llm/router.ts";
import type { LlmProvider } from "../llm/types.ts";
import type { SessionMemoryStore } from "../memory/session-memory-store.ts";
import { agentRequestContext } from "./agent-request-context.ts";
import { type RunAskParams, runAsk } from "./run-ask.ts";
import {
  fakeConversationalAgent,
  spySessionMemoryStore,
  stubConsent,
  stubDispatcher,
  stubPaths,
} from "./testing/run-ask-setup.test-helpers.ts";

/** Stopping an answer, with the real router and providers against a model server that never finishes. */

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

/** A local model server; `closed` resolves when the caller drops a generate request. */
function endlessModel() {
  const closed = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/api/tags") return Response.json({ models: [{ name: "m" }] });
      if (path === "/health") return new Response("ok");
      req.signal.addEventListener("abort", () => closed.resolve(), { once: true });
      started.resolve();
      if (path === "/completion") return closed.promise.then(() => new Response("late"));
      const line = new TextEncoder().encode(`${JSON.stringify({ response: "word " })}\n`);
      return new Response(
        new ReadableStream({
          async pull(c) {
            await Bun.sleep(5);
            c.enqueue(line);
          },
        }),
      );
    },
  });
  cleanups.push(() => void server.stop(true));
  return { url: `http://127.0.0.1:${String(server.port)}`, closed: closed.promise, started };
}

function routerOf(...providers: LlmProvider[]): LlmRouter {
  const router = new LlmRouter({
    preferLocal: true,
    localModel: "m",
    minReasoningParams: 0,
    enforceAirGap: false,
    routePriority: providers.map((p) => `${p.providerId}/m`),
  });
  for (const p of providers) router.registerRoute(p, "m");
  return router;
}

/** One ask in a session, over an index that is not empty. */
function ask(over: Partial<RunAskParams>) {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  db.run(
    "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
  );
  const localIndex = new LocalIndex(db);
  cleanups.push(() => localIndex.close());
  const { store, appended } = spySessionMemoryStore();
  const run = agentRequestContext.run({ sessionId: "s" }, () =>
    runAsk({
      input: "tell me a long story",
      stream: true,
      clientId: "c",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher: stubDispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
      sessionMemoryStore: store,
      classify: async () => ({
        intent: "unknown",
        entities: {},
        requiresHITL: false,
        confidence: 0,
      }),
      ...over,
    }),
  );
  return { run, appended };
}

function countingProvider() {
  const calls = { n: 0 };
  const provider: LlmProvider = {
    providerId: "second",
    isLocal: true,
    isAvailable: async () => true,
    listModels: async () => [{ provider: "second", modelName: "m" }],
    generate: async () => {
      calls.n += 1;
      return {
        text: "x",
        tokensIn: 0,
        tokensOut: 0,
        modelUsed: "m",
        isLocal: true,
        provider: "second",
      };
    },
  };
  return { provider, calls };
}

describe("a stopped answer", () => {
  test("closes the streaming model request, tries nothing else, and saves no turn", async () => {
    const model = endlessModel();
    const ac = new AbortController();
    const second = countingProvider();
    let agentCalls = 0;
    const agent = {
      stream: () => {
        agentCalls += 1;
        throw new Error("the agent must not run");
      },
    } as unknown as Agent;
    const { run, appended } = ask({
      signal: ac.signal,
      sendChunk: () => ac.abort(),
      llmRouter: routerOf(new OllamaProvider(model.url, "m"), second.provider),
      conversationalAgent: agent,
    });
    await expect(run).rejects.toBeInstanceOf(AskStoppedError);
    await model.closed;
    expect({ second: second.calls.n, agentCalls, appended }).toEqual({
      second: 0,
      agentCalls: 0,
      appended: [],
    });
  });

  test("closes a llama.cpp request that has not answered yet", async () => {
    const model = endlessModel();
    const ac = new AbortController();
    const second = countingProvider();
    const { run } = ask({
      signal: ac.signal,
      llmRouter: routerOf(new LlamaCppProvider(model.url, "m"), second.provider),
    });
    void model.started.promise.then(() => ac.abort());
    await expect(run).rejects.toBeInstanceOf(AskStoppedError);
    await model.closed;
    expect(second.calls.n).toBe(0);
  });

  test("while the question is still being classified, starts no answer", async () => {
    const ac = new AbortController();
    const second = countingProvider();
    const { run, appended } = ask({
      signal: ac.signal,
      llmRouter: routerOf(second.provider),
      classify: async () => {
        ac.abort();
        return { intent: "unknown", entities: {}, requiresHITL: false, confidence: 0 };
      },
    });
    await expect(run).rejects.toBeInstanceOf(AskStoppedError);
    expect(second.calls.n).toBe(0);
    expect(appended).toEqual([]);
  });

  test("reaches the agent, and an agent that just ends early is not saved as an answer", async () => {
    const ac = new AbortController();
    let given: unknown;
    const agent = {
      stream: async (_prompt: unknown, options: { abortSignal?: AbortSignal }) => {
        given = options.abortSignal;
        ac.abort();
        return { fullStream: (async function* () {})(), text: Promise.resolve("half an ans") };
      },
    } as unknown as Agent;
    const { run, appended } = ask({ signal: ac.signal, conversationalAgent: agent });
    await expect(run).rejects.toBeInstanceOf(AskStoppedError);
    expect(given).toBe(ac.signal);
    expect(appended).toEqual([]);
  });

  test("while the turn is being saved, ends the turn instead of answering", async () => {
    const ac = new AbortController();
    const sessionMemoryStore = {
      getRecentTurns: async () => [],
      appendAll: async (_chunks: unknown, signal?: AbortSignal) => {
        ac.abort();
        throwIfAskStopped(signal);
      },
    } as unknown as SessionMemoryStore;
    const { run } = ask({
      signal: ac.signal,
      conversationalAgent: fakeConversationalAgent("done"),
      sessionMemoryStore,
    });
    await expect(run).rejects.toBeInstanceOf(AskStoppedError);
  });

  test("an answer nobody stopped is still saved", async () => {
    const { run, appended } = ask({
      stream: false,
      signal: new AbortController().signal,
      conversationalAgent: fakeConversationalAgent("done"),
    });
    expect((await run).reply).toBe("done");
    expect(appended).toHaveLength(2);
  });
});
