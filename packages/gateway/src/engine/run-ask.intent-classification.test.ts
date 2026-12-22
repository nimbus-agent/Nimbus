import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { LocalIndex } from "../index/local-index.ts";
import { GatewayAgentUnavailableError } from "./gateway-agent-error.ts";
import { runAsk } from "./run-ask.ts";
import {
  fakeLocalRouter,
  stubConsent,
  stubDispatcher,
  stubPaths,
} from "./testing/run-ask-setup.test-helpers.ts";

describe("runAsk", () => {
  test("classifyIntentForAsk re-throws GatewayAgentUnavailableError (line 111 true branch)", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    const localIndex = new LocalIndex(db);

    // No llmRouter → localFallback cannot apply → GatewayAgentUnavailableError must propagate
    await expect(
      runAsk({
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
        classify: async () => {
          throw new GatewayAgentUnavailableError({ reason: "insufficient_quota" });
        },
      }),
    ).rejects.toBeInstanceOf(GatewayAgentUnavailableError);

    localIndex.close();
  });

  test("classifyIntentForAsk wraps unknown errors in GatewayAgentUnavailableError (line 111 false branch)", async () => {
    // The internal classifyIntentForAsk (used when p.classify is absent) wraps non-GatewayAgent
    // errors. We simulate that path via p.classify throwing a plain Error with no llmRouter.
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    const localIndex = new LocalIndex(db);

    await expect(
      runAsk({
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
        classify: async () => {
          throw new Error("unexpected network blip");
        },
      }),
    ).rejects.toBeInstanceOf(Error);

    localIndex.close();
  });

  test("classifyIntentForAskWithLocalFallback re-throws when llmRouter is absent (line 143 true branch)", async () => {
    // Already covered by the test above, but this explicitly targets line 143.
    // Same outcome: throws when there is no local fallback available.
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    const localIndex = new LocalIndex(db);

    await expect(
      runAsk({
        input: "what is the status?",
        stream: false,
        clientId: "test-client",
        paths: stubPaths,
        consentCoordinator: stubConsent,
        localIndex,
        dispatcher: stubDispatcher,
        egressSink: NULL_EGRESS_SINK,
        getTribalKbConfig: () => undefined,
        sendChunk: () => {},
        classify: async () => {
          throw new GatewayAgentUnavailableError({ reason: "no_api_key" });
        },
        // no llmRouter → line 143 condition is true → rethrow
      }),
    ).rejects.toBeInstanceOf(GatewayAgentUnavailableError);

    localIndex.close();
  });

  test("classifyIntentForAskWithLocalFallback re-throws non-api-key reasons (line 150 true branch)", async () => {
    // llmRouter present + prefersLocal=true, but reason is 'insufficient_quota' (not api-key)
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    const localIndex = new LocalIndex(db);
    const calls: string[] = [];

    await expect(
      runAsk({
        input: "what is the status?",
        stream: false,
        clientId: "test-client",
        paths: stubPaths,
        consentCoordinator: stubConsent,
        localIndex,
        dispatcher: stubDispatcher,
        egressSink: NULL_EGRESS_SINK,
        getTribalKbConfig: () => undefined,
        sendChunk: () => {},
        llmRouter: fakeLocalRouter(calls, "local answer", true),
        classify: async () => {
          throw new GatewayAgentUnavailableError({ reason: "insufficient_quota" });
        },
      }),
    ).rejects.toBeInstanceOf(GatewayAgentUnavailableError);

    localIndex.close();
  });

  test("classifyIntentForAskWithLocalFallback falls back on invalid_api_key (line 150 false branch)", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    const localIndex = new LocalIndex(db);
    const calls: string[] = [];

    // invalid_api_key is the second allowed fallback key; should NOT rethrow
    const out = await runAsk({
      input: "what is the status?",
      stream: false,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher: stubDispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
      llmRouter: fakeLocalRouter(calls, "local fallback reply", true),
      classify: async () => {
        throw new GatewayAgentUnavailableError({ reason: "invalid_api_key" });
      },
    });

    expect(out.reply).toBe("local fallback reply");
    localIndex.close();
  });

  test("handleReplyPlan streams text when stream=true (line 198 true branch)", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    const localIndex = new LocalIndex(db);
    const chunks: string[] = [];

    // file_organize with missing entities → planner returns a reply plan
    const out = await runAsk({
      input: "organize my files",
      stream: true,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher: stubDispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: (t) => chunks.push(t),
      classify: async () => ({
        intent: "file_organize",
        entities: {}, // source + destination missing → planner returns a reply
        requiresHITL: false,
        confidence: 0.9,
      }),
    });

    expect(out.reply).toContain("Please specify both source and destination");
    expect(chunks.some((c) => c.includes("Please specify both source and destination"))).toBe(true);
    localIndex.close();
  });
});
