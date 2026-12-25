import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { LocalIndex } from "../index/local-index.ts";
import type { SessionMemoryStore } from "../memory/session-memory-store.ts";
import { agentRequestContext } from "./agent-request-context.ts";
import { runAsk } from "./run-ask.ts";
import {
  fakeConversationalAgent,
  spySessionMemoryStore,
  stubConsent,
  stubDispatcher,
  stubPaths,
} from "./testing/run-ask-setup.test-helpers.ts";

describe("runAsk", () => {
  test("BUG-005: appends user input + assistant reply to SessionMemoryStore when sessionId is in the request context", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    const localIndex = new LocalIndex(db);
    const { store, appended } = spySessionMemoryStore();

    await agentRequestContext.run({ sessionId: "sess-runask" }, async () => {
      const out = await runAsk({
        input: "draft a gmail to me",
        stream: false,
        clientId: "test-client",
        paths: stubPaths,
        consentCoordinator: stubConsent,
        localIndex,
        dispatcher: stubDispatcher,
        egressSink: NULL_EGRESS_SINK,
        getTribalKbConfig: () => undefined,
        sendChunk: () => {},
        conversationalAgent: fakeConversationalAgent("ok, draft created"),
        sessionMemoryStore: store,
        classify: async () => ({
          intent: "unknown",
          entities: {},
          requiresHITL: false,
          confidence: 0,
        }),
      });
      // Tells the client not to append the same turn again.
      expect(out.turnSaved).toBe(true);
    });

    expect(appended).toHaveLength(2);
    expect(appended[0]).toMatchObject({
      sessionId: "sess-runask",
      role: "user",
      text: "draft a gmail to me",
    });
    expect(appended[1]).toMatchObject({
      sessionId: "sess-runask",
      role: "assistant",
      text: "ok, draft created",
    });

    localIndex.close();
  });

  test("BUG-005: skips append when sessionId is absent (preserves the no-memory path)", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    const localIndex = new LocalIndex(db);
    const { store, appended } = spySessionMemoryStore();

    await runAsk({
      input: "draft a gmail to me",
      stream: false,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher: stubDispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
      conversationalAgent: fakeConversationalAgent("ok, draft created"),
      sessionMemoryStore: store,
      classify: async () => ({
        intent: "unknown",
        entities: {},
        requiresHITL: false,
        confidence: 0,
      }),
    });

    expect(appended).toHaveLength(0);
    localIndex.close();
  });

  test("loadRecentConversationHistory skips when sessionId is empty string (line 394 branch)", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    const localIndex = new LocalIndex(db);
    let storeQueried = false;
    const store = {
      getRecentTurns: async () => {
        storeQueried = true;
        return [];
      },
      append: async () => {},
    } as unknown as SessionMemoryStore;

    // Run inside a context with an explicit empty sessionId
    await agentRequestContext.run({ sessionId: "" }, async () => {
      await runAsk({
        input: "hello",
        stream: false,
        clientId: "test-client",
        paths: stubPaths,
        consentCoordinator: stubConsent,
        localIndex,
        dispatcher: stubDispatcher,
        egressSink: NULL_EGRESS_SINK,
        getTribalKbConfig: () => undefined,
        sendChunk: () => {},
        conversationalAgent: fakeConversationalAgent("reply"),
        sessionMemoryStore: store,
        classify: async () => ({
          intent: "unknown",
          entities: {},
          requiresHITL: false,
          confidence: 0,
        }),
      });
    });

    // getRecentTurns must NOT be called for empty sessionId
    expect(storeQueried).toBe(false);
    localIndex.close();
  });

  test("loadRecentConversationHistory swallows errors from store (line 400 catch branch)", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    const localIndex = new LocalIndex(db);
    const store = {
      getRecentTurns: async (): Promise<never> => {
        throw new Error("db offline");
      },
      append: async () => {},
    } as unknown as SessionMemoryStore;

    let replyReceived = "";
    await agentRequestContext.run({ sessionId: "sess-err" }, async () => {
      const out = await runAsk({
        input: "hello",
        stream: false,
        clientId: "test-client",
        paths: stubPaths,
        consentCoordinator: stubConsent,
        localIndex,
        dispatcher: stubDispatcher,
        egressSink: NULL_EGRESS_SINK,
        getTribalKbConfig: () => undefined,
        sendChunk: () => {},
        conversationalAgent: fakeConversationalAgent("fallback reply"),
        sessionMemoryStore: store,
        classify: async () => ({
          intent: "unknown",
          entities: {},
          requiresHITL: false,
          confidence: 0,
        }),
      });
      replyReceived = out.reply;
    });

    // The error from the store should be swallowed; the agent still replies
    expect(replyReceived).toBe("fallback reply");
    localIndex.close();
  });

  test("persistConversationTurn swallows errors from store.append (line 429 catch branch)", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    const localIndex = new LocalIndex(db);
    const store = {
      getRecentTurns: async () => [],
      append: async (): Promise<never> => {
        throw new Error("write failed");
      },
    } as unknown as SessionMemoryStore;

    let replyReceived = "";
    await agentRequestContext.run({ sessionId: "sess-append-err" }, async () => {
      const out = await runAsk({
        input: "hello",
        stream: false,
        clientId: "test-client",
        paths: stubPaths,
        consentCoordinator: stubConsent,
        localIndex,
        dispatcher: stubDispatcher,
        egressSink: NULL_EGRESS_SINK,
        getTribalKbConfig: () => undefined,
        sendChunk: () => {},
        conversationalAgent: fakeConversationalAgent("persisted reply"),
        sessionMemoryStore: store,
        classify: async () => ({
          intent: "unknown",
          entities: {},
          requiresHITL: false,
          confidence: 0,
        }),
      });
      replyReceived = out.reply;
      expect(out.turnSaved).toBeUndefined();
    });

    // append errors are best-effort — the call must still complete successfully
    expect(replyReceived).toBe("persisted reply");
    localIndex.close();
  });
});
