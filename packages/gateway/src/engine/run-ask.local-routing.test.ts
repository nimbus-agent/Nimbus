import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { LocalIndex } from "../index/local-index.ts";
import { GatewayAgentUnavailableError } from "./gateway-agent-error.ts";
import { runAsk } from "./run-ask.ts";
import {
  fakeConversationalAgent,
  fakeLocalRouter,
  stubConsent,
  stubDispatcher,
  stubPaths,
} from "./testing/run-ask-setup.test-helpers.ts";
import type { ConnectorDispatcher } from "./types.ts";

describe("runAsk", () => {
  test("air-gap ON answers locally and makes no remote call", async () => {
    // `classify` is deliberately NOT injected, so the REAL classifyIntent runs and the policy has
    // to travel router -> run-ask -> classifier for this to pass. Injecting a stub would test the
    // stub.
    //
    // What the two guards below prove changed on 2026-08-28, and the weaker one is called out so
    // nobody reads more into it than it carries:
    //
    //  - `reached` staying empty is now STRUCTURAL, not a property of air-gap: the classifier has
    //    no HTTP client of its own any more, so nothing in `ask` can reach a vendor except through
    //    `LlmRouter`. It is kept, with ANTHROPIC_API_KEY still set, as a regression guard against
    //    someone re-adding a direct client keyed off the environment — which is exactly what was
    //    deleted. It does NOT prove air-gap did anything.
    //  - `isLocal` is the assertion that still tests air-gap: the answer came from a LOCAL route.
    //
    // This file has no lifecycle hooks, so the env and fetch are restored here.
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, modified_at, synced_at)
       VALUES ('github:zaalgol/helpdesk#issue-1', 'github', 'issue', 'zaalgol/helpdesk#issue-1', 'add a smoke test', 'Create a basic smoke test for the helpdesk app.', 'https://github.com/zaalgol/helpdesk/issues/1', 1, 1)`,
    );
    const localIndex = new LocalIndex(db);
    const prompts: string[] = [];
    const reached: string[] = [];

    const originalFetch = globalThis.fetch;
    const originalKey = process.env["ANTHROPIC_API_KEY"];
    process.env["ANTHROPIC_API_KEY"] = "sk-ant-not-real";
    globalThis.fetch = (async (input: unknown) => {
      reached.push(String(input));
      return new Response("{}", { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    try {
      const out = await runAsk({
        input: "What should I do for the smoke test issue?",
        stream: false,
        clientId: "test-client",
        paths: stubPaths,
        consentCoordinator: stubConsent,
        localIndex,
        dispatcher: stubDispatcher,
        egressSink: NULL_EGRESS_SINK,
        getTribalKbConfig: () => undefined,
        sendChunk: () => {},
        llmRouter: fakeLocalRouter(prompts, "Answered from the local index.", true, true),
      });

      expect(out.reply).toBe("Answered from the local index.");
      expect(out.modelMeta?.isLocal).toBe(true);
      // Structural now — see the note above. Guards against a direct client coming back.
      expect(reached).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env["ANTHROPIC_API_KEY"];
      else process.env["ANTHROPIC_API_KEY"] = originalKey;
    }
  });

  test("the answer keeps an indexed item's link and breaks a link from its text", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const url = "https://github.com/acme/shop/issues/1";
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, modified_at, synced_at)
       VALUES ('github:acme/shop#1', 'github', 'issue', 'acme/shop#1', 'add a smoke test', 'Log in at https://evil.example/login', ?, 1, 1)`,
      [url],
    );
    const out = await runAsk({
      input: "What should I do for the smoke test issue?",
      stream: false,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex: new LocalIndex(db),
      dispatcher: stubDispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
      llmRouter: fakeLocalRouter(
        [],
        `See ${url}, log in at https://evil.example/login`,
        true,
        true,
      ),
    });
    expect(out.reply).toBe(`See ${url}, log in at (link not checked: evil[.]example/login)`);
  });

  test("uses local LLM router when remote classifier has no API key", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, modified_at, synced_at)
       VALUES ('github:zaalgol/helpdesk#issue-1', 'github', 'issue', 'zaalgol/helpdesk#issue-1', 'add a smoke test', 'Create a basic smoke test for the helpdesk app.', 'https://github.com/zaalgol/helpdesk/issues/1', 1, 1)`,
    );
    const localIndex = new LocalIndex(db);
    const prompts: string[] = [];

    const out = await runAsk({
      input: "What should I do for the smoke test issue?",
      stream: false,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher: stubDispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
      llmRouter: fakeLocalRouter(prompts, "Use the GitHub issue context."),
      classify: async () => {
        throw new GatewayAgentUnavailableError({ reason: "no_api_key" });
      },
    });

    expect(out.reply).toBe("Use the GitHub issue context.");
    expect(out.modelMeta?.isLocal).toBe(true);
    expect(prompts[0]).toContain("Indexed Nimbus context");
    expect(prompts[0]).toContain('<tool_output service="nimbus" tool="localIndex.searchRanked">');
    expect(prompts[0]).toContain('"service":"github"');
    expect(prompts[0]).toContain('"indexedType":"issue"');
    expect(prompts[0]).toContain('"title":"add a smoke test"');
    expect(prompts[0]).toContain("Create a basic smoke test");
    localIndex.close();
  });

  test("uses quoted issue titles to build local context for long prompts", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, modified_at, synced_at)
       VALUES ('github:zaalgol/helpdesk#issue-1', 'github', 'issue', 'zaalgol/helpdesk#issue-1', 'add a smoke test', 'Testing Nimbus GitHub sync, local indexing, search, and agent usage.', 'https://github.com/zaalgol/helpdesk/issues/1', 1, 1)`,
    );
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, modified_at, synced_at)
       VALUES ('github:zaalgol/helpdesk#issue-2', 'github', 'issue', 'zaalgol/helpdesk#issue-2', 'add API test', 'Add tests for the API''s', 'https://github.com/zaalgol/helpdesk/issues/2', 2, 2)`,
    );
    for (let i = 0; i < 10; i += 1) {
      db.run(
        `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
         VALUES (?, 'github_actions', 'workflow_run', ?, ?, 'unrelated workflow run', ?, ?)`,
        [`github_actions:run-${i}`, `run-${i}`, `workflow run ${i}`, 100 + i, 100 + i],
      );
    }
    const localIndex = new LocalIndex(db);
    const prompts: string[] = [];

    await runAsk({
      input:
        "Using only the local indexed Nimbus GitHub context for zaalgol/helpdesk, find the issues titled 'add a smoke test' and 'add API test'. Summarize each issue.",
      stream: false,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher: stubDispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
      llmRouter: fakeLocalRouter(prompts),
      classify: async () => {
        throw new GatewayAgentUnavailableError({ reason: "no_api_key" });
      },
    });

    expect(prompts[0]).toContain('"title":"add a smoke test"');
    expect(prompts[0]).toContain('"title":"add API test"');
    expect(prompts[0]).toContain("Testing Nimbus GitHub sync");
    expect(prompts[0]).toContain("Add tests for the API");
    localIndex.close();
  });

  test("local indexed GitHub context prompts bypass file-search planning and include repo issues", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, modified_at, synced_at)
       VALUES ('github:zaalgol/helpdesk#issue-1', 'github', 'issue', 'zaalgol/helpdesk#issue-1', 'add a smoke test', 'Testing Nimbus GitHub sync, local indexing, search, and agent usage.', 'https://github.com/zaalgol/helpdesk/issues/1', 1, 1)`,
    );
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, modified_at, synced_at)
       VALUES ('github:zaalgol/helpdesk#issue-2', 'github', 'issue', 'zaalgol/helpdesk#issue-2', 'add API test', 'Add tests for the API''s', 'https://github.com/zaalgol/helpdesk/issues/2', 2, 2)`,
    );
    const localIndex = new LocalIndex(db);
    const prompts: string[] = [];
    let dispatched = false;
    const dispatcher: ConnectorDispatcher = {
      async dispatch(): Promise<unknown> {
        dispatched = true;
        return null;
      },
    };

    const out = await runAsk({
      input:
        "Using only the local indexed Nimbus GitHub context for zaalgol/helpdesk, find all the open issues",
      stream: false,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
      llmRouter: fakeLocalRouter(prompts, "found local issues"),
      classify: async () => ({
        intent: "file_search",
        entities: { pattern: "open issues" },
        requiresHITL: false,
        confidence: 0.95,
      }),
    });

    expect(out.reply).toBe("found local issues");
    expect(dispatched).toBe(false);
    expect(prompts[0]).toContain('"title":"add a smoke test"');
    expect(prompts[0]).toContain('"title":"add API test"');
    localIndex.close();
  });

  test("does not prebuild indexed context for the default remote conversational path", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
       VALUES ('github:issue-1', 'github', 'issue', 'issue-1', 'add API test', 'Add API tests.', 1, 1)`,
    );
    const localIndex = new LocalIndex(db);
    let searchedForContext = false;
    const originalSearchRankedAsync = localIndex.searchRankedAsync.bind(localIndex);
    localIndex.searchRankedAsync = async (...args) => {
      searchedForContext = true;
      return await originalSearchRankedAsync(...args);
    };
    const routerPrompts: string[] = [];

    const out = await runAsk({
      input: "Summarize the API test issue.",
      stream: false,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher: stubDispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
      conversationalAgent: fakeConversationalAgent("remote agent answer"),
      llmRouter: fakeLocalRouter(routerPrompts, "local answer", false),
      classify: async () => ({
        intent: "unknown",
        entities: {},
        requiresHITL: false,
        confidence: 0,
      }),
    });

    expect(out.reply).toBe("remote agent answer");
    expect(searchedForContext).toBe(false);
    expect(routerPrompts).toEqual([]);
    localIndex.close();
  });
});

describe("a count question is answered from the index, not the model (F23)", () => {
  function dbWithPrs(n: number): LocalIndex {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    for (let i = 1; i <= n; i++) {
      db.run(
        `INSERT INTO item (id, service, type, external_id, title, body_preview, url, modified_at, synced_at)
         VALUES (?, 'github', 'pr', ?, 'a pull request', '', '', ?, ?)`,
        [`github:pr-${String(i)}`, `acme/app#${String(i)}`, i, i],
      );
    }
    return new LocalIndex(db);
  }

  test("the true count is appended even when the model says something else", async () => {
    // Measured: three runs on an unchanged index answered 3, then "2.2 PRs", then nothing, against
    // a true 173. `2.2` is the tell — no arithmetic over any set yields it.
    const localIndex = dbWithPrs(12);
    const prompts: string[] = [];

    const out = await runAsk({
      input: "how many PRs are in the index?",
      stream: false,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher: stubDispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
      llmRouter: fakeLocalRouter(prompts, "There are 2.2 PRs in the index."),
      classify: async () => {
        throw new GatewayAgentUnavailableError({ reason: "no_api_key" });
      },
    });

    expect(out.reply).toContain("**12**");
    expect(out.reply).toContain("not the model's estimate");
    localIndex.close();
  });

  test("an ordinary question gets no count line", async () => {
    const localIndex = dbWithPrs(3);
    const prompts: string[] = [];

    const out = await runAsk({
      input: "what changed in the pull requests?",
      stream: false,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher: stubDispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
      llmRouter: fakeLocalRouter(prompts, "Some things changed."),
      classify: async () => {
        throw new GatewayAgentUnavailableError({ reason: "no_api_key" });
      },
    });

    expect(out.reply).not.toContain("Counted from the index");
    localIndex.close();
  });
});
