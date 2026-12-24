import { describe, expect, test } from "bun:test";
import { formatExplain } from "./explain-format.ts";
import { base } from "./testing/explain-format.test-helpers.ts";

describe("formatExplain honesty rules (spec §5)", () => {
  test("the recorded question is rendered — the field the whole privacy posture is justified by", () => {
    // Fix-wave finding CRITICAL 1: `question` survived capture, transport and parsing but reached
    // no line of human output. Without it a reader of `explain last` cannot tell WHICH ask a
    // report describes — load-bearing when the ring is shared with the ChatOps path, so the
    // newest record may legitimately be someone else's question.
    const out = formatExplain({ ...base, route: "empty_index" });
    expect(out).toContain(`Question:    ${base.question}`);
  });

  test("a score-less candidate renders n/a, never 0.00", () => {
    const out = formatExplain({
      ...base,
      route: "local_context",
      searchTerms: "rate limiting",
      truncation: { shown: 1, total: 1, atLeast: false },
      discardedTail: [],
      pool: [
        {
          sourceId: "x",
          service: "github",
          indexedType: "pr",
          title: "Add redis rate limiter",
          pass: { kind: "repo-slug", slug: "acme/api" },
          outcome: "shown",
        },
      ],
    });
    expect(out).toContain("n/a (direct query)");
    expect(out).not.toContain("0.00");
  });

  test("the agent route says ranking happened per tool call, not that nothing ranked", () => {
    const out = formatExplain({
      ...base,
      route: "agent_tools",
      toolCalls: [
        {
          toolId: "searchLocalIndex",
          service: "nimbus",
          status: "ok",
          durationMs: 12,
          paramsJson: '{"name":"rate"}',
          ranking: { totalMatches: 41, itemsInWindow: 8, sourceSummary: [] },
        },
      ],
    });
    expect(out).toMatch(/per tool call/i);
    expect(out).not.toMatch(/nothing ranked anything/i);
  });

  test("never claims the model READ what it was given", () => {
    const out = formatExplain({
      ...base,
      route: "local_context",
      searchTerms: "x",
      truncation: { shown: 8, total: 41, atLeast: false },
      discardedTail: [],
      pool: [],
    });
    expect(out).toContain("Given to the model: 8 of 41 matching items");
  });

  test("fewer matches than items given: the rest are nearest neighbours, and the line says so", () => {
    // Semantic ranking fills the context with the nearest items whether or not they hold a word
    // of the question. "8 of 36 matching items" counted those neighbours as matches.
    const out = formatExplain({
      ...base,
      route: "local_context",
      searchTerms: "weather tel aviv",
      truncation: { shown: 8, total: 0, atLeast: false },
      discardedTail: [],
      pool: [],
    });
    expect(out).toContain(
      "Given to the model: 8 items; no indexed item holds words of the question (those given are the nearest by meaning)",
    );
    expect(out).not.toContain("8 of 0");
  });

  test("some matches, fewer than the items given: the line does not say they were all given", () => {
    // The count is over the index. The per-service cap can leave a counted item out of the eight,
    // so "7 items hold words of the question" about the items given could be one too many.
    const out = formatExplain({
      ...base,
      route: "local_context",
      searchTerms: "rate limiter",
      truncation: { shown: 8, total: 7, atLeast: false },
      discardedTail: [],
      pool: [],
    });
    expect(out).toContain(
      "Given to the model: 8 items; 7 indexed items hold words of the question, and not all of those need be among the 8 (the others given are the nearest by meaning)",
    );
  });

  test("truncation.atLeast renders 'at least N', never an exact total (a probe ceiling, not a count)", () => {
    const out = formatExplain({
      ...base,
      route: "local_context",
      searchTerms: "x",
      truncation: { shown: 8, total: 40, atLeast: true },
      discardedTail: [],
      pool: [],
    });
    expect(out).toMatch(/at least 40/i);
    expect(out).not.toMatch(/of 40 matching items/i);
  });

  test("a fallback turn renders the local context pool that was actually in the agent's prompt", () => {
    const out = formatExplain({
      ...base,
      route: "agent_tools",
      fallbackFromLocalRouter: { error: "ECONNREFUSED" },
      toolCalls: [],
      localContextAlsoGiven: {
        searchTerms: "rate limiting",
        truncation: { shown: 1, total: 1, atLeast: false },
        discardedTail: [],
        pool: [
          {
            sourceId: "x",
            service: "github",
            indexedType: "pr",
            title: "Add redis rate limiter",
            pass: { kind: "repo-slug", slug: "acme/api" },
            outcome: "shown",
          },
        ],
      },
    });
    expect(out).toMatch(/local model failed/i);
    expect(out).toMatch(/local context assembled before the fallback/i);
    expect(out).toContain("Add redis rate limiter");
  });

  test("a non-fallback agent_tools turn never implies a local context pool was lost", () => {
    const out = formatExplain({
      ...base,
      route: "agent_tools",
      toolCalls: [
        {
          toolId: "searchLocalIndex",
          service: "nimbus",
          status: "ok",
          durationMs: 5,
          paramsJson: null,
        },
      ],
    });
    expect(out).not.toMatch(/local context assembled before the fallback/i);
    expect(out).not.toMatch(/fallback/i);
  });

  test("the empty-index route says the index was empty, not silence", () => {
    const out = formatExplain({ ...base, route: "empty_index" });
    expect(out).toMatch(/index was empty/i);
  });

  test("a failed route discloses its stage and error", () => {
    const out = formatExplain({
      ...base,
      route: "failed",
      stage: "retrieval",
      error: "SQLITE_BUSY",
    });
    expect(out).toContain("retrieval");
    expect(out).toContain("SQLITE_BUSY");
  });

  test("a 'dispatch'-stage failure is distinct from 'model', and carries the plan", () => {
    // Fix-wave finding IMPORTANT 3: a connector/executor failure must never be reported as a
    // model failure, and the plan that was being dispatched must survive onto the record.
    const out = formatExplain({
      ...base,
      route: "failed",
      stage: "dispatch",
      error: "ECONNRESET talking to the connector",
      plan: "actions: filesystem_search_files",
    });
    expect(out).toContain("Stage: dispatch");
    expect(out).not.toContain("Stage: model");
    expect(out).toContain("ECONNRESET talking to the connector");
    expect(out).toContain("actions: filesystem_search_files");
  });

  test("a non-dispatch failure never fabricates a plan line", () => {
    const out = formatExplain({
      ...base,
      route: "failed",
      stage: "model",
      error: "boom",
    });
    expect(out).not.toContain("Plan:");
  });

  test("no model route resolved is disclosed rather than fabricated", () => {
    const out = formatExplain({
      askedAt: base.askedAt,
      durationMs: base.durationMs,
      question: base.question,
      source: "local",
      persona: "standard",
      classifier: { called: false, reason: "empty index" },
      route: "empty_index",
    });
    expect(out).toMatch(/no model route was resolved/i);
  });

  test("a called classifier renders intent/confidence/destination and its entities", () => {
    const out = formatExplain({
      ...base,
      classifier: {
        called: true,
        intent: "file_search",
        confidence: 0.87,
        entities: { pattern: "*.md" },
        destination: "anthropic",
      },
      route: "empty_index",
    });
    expect(out).toContain("intent=file_search");
    expect(out).toContain("confidence=0.87");
    expect(out).toContain("destination=anthropic");
    expect(out).toContain("entities={pattern=*.md}");
    expect(out).not.toMatch(/not called/i);
  });

  test("a called classifier with no entities renders no entities clause at all", () => {
    // The empty-entities half of the ternary: an empty `{}` must render no trailing
    // `entities={...}` clause, never an empty `entities={}`.
    const out = formatExplain({
      ...base,
      classifier: {
        called: true,
        intent: "unknown",
        confidence: 0.1,
        entities: {},
        destination: "ollama",
      },
      route: "empty_index",
    });
    expect(out).toContain("intent=unknown confidence=0.10 destination=ollama");
    expect(out).not.toContain("entities={");
  });

  test("noColor renders a plain title with no ANSI escape codes", () => {
    const colored = formatExplain({ ...base, route: "empty_index" });
    const plain = formatExplain({ ...base, route: "empty_index" }, { noColor: true });
    expect(colored).toContain(String.fromCodePoint(27));
    expect(plain).not.toContain(String.fromCodePoint(27));
    expect(plain).toContain("nimbus explain last");
  });
});
