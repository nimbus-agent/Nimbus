import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { LocalIndex } from "../index/local-index.ts";
import { NoLlmProviderError } from "../llm/provider-error.ts";
import type { LlmRouter } from "../llm/router.ts";
import type { PlatformPaths } from "../platform/paths.ts";
import { AskExplainRecorder } from "./ask-explain-recorder.ts";
import {
  DEMO_NO_LLM_CONFIGURED_MESSAGE,
  GatewayAgentUnavailableError,
  NO_LLM_SENTINEL,
} from "./gateway-agent-error.ts";
import { type RunAskParams, resolveLocalContextItemLimit, runAsk } from "./run-ask.ts";
import {
  fakeConversationalAgent,
  stubConsent,
  stubDispatcher,
  stubPaths,
} from "./testing/run-ask-setup.test-helpers.ts";

/** A demo-rooted gateway's paths (I41): `runAsk` derives demo-ness from `paths.demo` alone. */
const demoPaths: PlatformPaths = { ...stubPaths, demo: true };

describe("runAsk", () => {
  test("returns onboarding guidance when index has zero items (no LLM path)", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const localIndex = new LocalIndex(db);
    const out = await runAsk({
      input: "What did I work on yesterday?",
      stream: false,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher: stubDispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
    });
    expect(out.reply).toContain("No data indexed yet");
    expect(out.reply).toContain("nimbus connector auth");
    // The step that needs no account is named first.
    expect(out.reply).toContain("run nimbus init in a git repository");
    expect(out.reply.indexOf("nimbus init")).toBeLessThan(
      out.reply.indexOf("nimbus connector auth"),
    );
    localIndex.close();
  });

  test("paths.demo: returns the demo-seed guidance instead of connector-auth onboarding", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const localIndex = new LocalIndex(db);
    const out = await runAsk({
      input: "What did I work on yesterday?",
      stream: false,
      clientId: "test-client",
      paths: demoPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher: stubDispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
    });
    expect(out.reply).toContain("No data indexed yet");
    expect(out.reply).toContain("This is the demo root");
    expect(out.reply).toContain("nimbus demo");
    expect(out.reply).not.toContain("nimbus connector auth");
    localIndex.close();
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Branch-coverage additions (true-coverage B1)
  // ──────────────────────────────────────────────────────────────────────────

  test("empty-index guidance is streamed when stream=true (line 101 true branch)", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const localIndex = new LocalIndex(db);
    const chunks: string[] = [];

    const out = await runAsk({
      input: "What did I work on yesterday?",
      stream: true,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher: stubDispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: (t) => chunks.push(t),
    });

    expect(out.reply).toContain("No data indexed yet");
    expect(chunks.some((c) => c.includes("No data indexed yet"))).toBe(true);
    localIndex.close();
  });

  test("empty-index guidance is NOT returned when input is blank (line 98 early-return)", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const localIndex = new LocalIndex(db);

    // blank input → emptyIndexGuidanceIfNeeded returns undefined even if indexed=0
    // classify returns unknown so it falls into the conversational path; needs an agent or llmRouter
    const out = await runAsk({
      input: "   ",
      stream: false,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher: stubDispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
      conversationalAgent: fakeConversationalAgent("blank-input reply"),
      classify: async () => ({
        intent: "unknown",
        entities: {},
        requiresHITL: false,
        confidence: 0,
      }),
    });

    // blank input does NOT short-circuit to the empty-index guidance
    expect(out.reply).not.toContain("No data indexed yet");
    localIndex.close();
  });

  test("countIndexedItems uses WeakMap cache on second call (line 66 cache-hit branch)", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const localIndex = new LocalIndex(db);

    // First call: populates the cache (cache miss)
    await runAsk({
      input: "What did I work on?",
      stream: false,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher: stubDispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
    });

    // Insert an item AFTER the cache is populated — the second call should still
    // see zero (cache hit) rather than the new row.
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:2', 'x', 'note', '2', 't2', 2, 2)",
    );

    // Second call within TTL: should still get the onboarding guidance because the
    // cache returns the old count (0), not the updated count (1).
    const out = await runAsk({
      input: "What did I work on?",
      stream: false,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher: stubDispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
    });

    // If the cache hit branch runs, the count is still 0 → returns onboarding guidance.
    expect(out.reply).toContain("No data indexed yet");
    localIndex.close();
  });

  test("countIndexedItems returns undefined when getDatabase is not a function (line 59 guard)", async () => {
    // Create a LocalIndex-shaped object without getDatabase → countIndexedItems returns undefined
    // → indexed=undefined → emptyIndexGuidanceIfNeeded(p, undefined) returns undefined (no guidance)
    // → falls through to classifyIntent path.
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    // Partial localIndex shape: no getDatabase method
    const partialIndex = {
      searchRanked: () => [],
      searchRankedAsync: async () => ({
        items: [],
        retrieval: { vectorRanked: false, reason: "no_query", partial: null, backfill: null },
      }),
      getBodyPreview: () => undefined,
    } as unknown as InstanceType<typeof LocalIndex>;

    const out = await runAsk({
      input: "hello",
      stream: false,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex: partialIndex,
      dispatcher: stubDispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
      conversationalAgent: fakeConversationalAgent("no-db reply"),
      classify: async () => ({
        intent: "unknown",
        entities: {},
        requiresHITL: false,
        confidence: 0,
      }),
    });

    // Should not return guidance (indexed=undefined → not 0)
    expect(out.reply).toBe("no-db reply");
  });
});

// ---------------------------------------------------------------------------
// resolveLocalContextItemLimit
//
// `ask` fed the model 8 indexed items regardless of the model behind it. That
// budget was sized for a 3B local model; a 14B-class model with a 128k window
// can hold far more, and the 8-item cap — not the model — was what made `ask`
// answer "no data available" while 71 items matched. Default stays 8 so no
// existing deployment changes behaviour; the override is opt-in.
// ---------------------------------------------------------------------------

const ASK_ITEMS_ENV = "NIMBUS_ASK_CONTEXT_ITEMS";

function withAskItemsEnv<T>(value: string | undefined, fn: () => T): T {
  const prev = process.env[ASK_ITEMS_ENV];
  if (value === undefined) delete process.env[ASK_ITEMS_ENV];
  else process.env[ASK_ITEMS_ENV] = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env[ASK_ITEMS_ENV];
    else process.env[ASK_ITEMS_ENV] = prev;
  }
}

describe("resolveLocalContextItemLimit", () => {
  test("defaults to 8, preserving the shipped context budget", () => {
    expect(withAskItemsEnv(undefined, resolveLocalContextItemLimit)).toBe(8);
  });

  test("honours NIMBUS_ASK_CONTEXT_ITEMS when it is a positive integer", () => {
    expect(withAskItemsEnv("40", resolveLocalContextItemLimit)).toBe(40);
  });

  test("falls back to the default when the override is not a positive integer", () => {
    for (const bad of ["", "abc", "0", "-3", "40ms", "1.5", "12abc"]) {
      expect(withAskItemsEnv(bad, resolveLocalContextItemLimit)).toBe(8);
    }
  });
});

describe("the demo no-LLM guidance comes from runAsk, for every client (I41)", () => {
  /** A non-empty index: runAsk answers the empty case with onboarding before any LLM question. */
  function seededIndex(): LocalIndex {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    return new LocalIndex(db);
  }

  /** The demo gateway's real shape: a router exists, zero routes are eligible, no agent. */
  function emptyRouteTable(): LlmRouter {
    return {
      prefersLocal: () => true,
      enforcesAirGap: () => false,
      generate: async () => {
        throw new NoLlmProviderError("agent_step");
      },
    } as unknown as LlmRouter;
  }

  /** The error `runAsk` threw, or `undefined` if it answered. */
  async function askError(paths: PlatformPaths, extra: Partial<RunAskParams>): Promise<unknown> {
    const localIndex = seededIndex();
    try {
      await runAsk({
        input: "what is going on with payment-service?",
        stream: false,
        clientId: "test-client",
        paths,
        consentCoordinator: stubConsent,
        localIndex,
        dispatcher: stubDispatcher,
        egressSink: NULL_EGRESS_SINK,
        getTribalKbConfig: () => undefined,
        sendChunk: () => {},
        classify: async () => ({
          intent: "unknown",
          entities: {},
          requiresHITL: false,
          confidence: 0,
        }),
        ...extra,
      });
      return undefined;
    } catch (e) {
      return e;
    } finally {
      localIndex.close();
    }
  }

  function expectDemoGuidance(e: unknown): void {
    expect(e).toBeInstanceOf(GatewayAgentUnavailableError);
    const msg = (e as Error).message;
    expect(msg.startsWith(NO_LLM_SENTINEL)).toBe(true);
    expect(msg).toBe(DEMO_NO_LLM_CONFIGURED_MESSAGE);
    expect(msg).not.toContain("nimbus stop");
    expect(msg).not.toContain("nimbus.toml");
  }

  test("demo, conversational route over an empty route table → the demo guidance", async () => {
    expectDemoGuidance(await askError(demoPaths, { llmRouter: emptyRouteTable() }));
  });

  test("demo, --devil with nothing to talk to (the guard that throws directly) → the demo guidance", async () => {
    expectDemoGuidance(await askError(demoPaths, { devil: true }));
  });

  test("demo, the classifier refusing no_api_key → the demo guidance", async () => {
    expectDemoGuidance(
      await askError(demoPaths, {
        classify: async () => {
          throw new GatewayAgentUnavailableError({ reason: "no_api_key" });
        },
      }),
    );
  });

  test("the explain record carries the demo error the client actually received", async () => {
    const recorder = new AskExplainRecorder();
    await askError(demoPaths, { llmRouter: emptyRouteTable(), explainRecorder: recorder });
    expect(JSON.stringify(recorder.last())).toContain("The demo does not configure one.");
  });

  test("NOT demo, the same empty route table → the real-install guidance, unchanged", async () => {
    const e = await askError(stubPaths, { llmRouter: emptyRouteTable() });
    expect(e).toBeInstanceOf(GatewayAgentUnavailableError);
    expect((e as Error).message.startsWith(NO_LLM_SENTINEL)).toBe(true);
    expect((e as Error).message).toContain("nimbus stop && nimbus start");
    expect((e as Error).message).not.toBe(DEMO_NO_LLM_CONFIGURED_MESSAGE);
  });

  test("demo leaves every other refusal reason alone", async () => {
    const e = await askError(demoPaths, {
      classify: async () => {
        throw new GatewayAgentUnavailableError({ reason: "invalid_api_key", provider: "openai" });
      },
    });
    expect((e as GatewayAgentUnavailableError).reason).toBe("invalid_api_key");
    expect((e as Error).message).toContain("OpenAI rejected the API key");
  });
});
