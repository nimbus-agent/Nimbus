import { describe, expect, test } from "bun:test";
import { transitionHealth } from "../connectors/health.ts";
import type { LocalIndex } from "../index/local-index.ts";
import { createNimbusEngineAgent, readRanking } from "./agent.ts";
import { agentRequestContext, givenItems } from "./agent-request-context.ts";
import {
  getTool,
  parseEnvelope,
  seedItem,
  setupAgentTests,
  TEST_EGRESS_DB,
  TEST_VENDOR,
} from "./testing/agent.test-helpers.ts";

const { freshIndex } = setupAgentTests();

interface SearchCall {
  query: { service?: string; itemType?: string; name?: string; limit?: number };
  options: { semantic?: boolean; contextChunks?: number } | undefined;
}

function spyOnSearchRanked(localIndex: LocalIndex): {
  calls: SearchCall[];
  restore: () => void;
} {
  const calls: SearchCall[] = [];
  const orig = localIndex.searchRankedAsync.bind(localIndex);
  (
    localIndex as unknown as {
      searchRankedAsync: (q: unknown, o: unknown) => Promise<unknown>;
    }
  ).searchRankedAsync = async (q: unknown, o: unknown) => {
    calls.push({
      query: q as SearchCall["query"],
      options: o as SearchCall["options"],
    });
    return orig(q as SearchCall["query"], o as SearchCall["options"]);
  };
  return {
    calls,
    restore: () => {
      (localIndex as unknown as { searchRankedAsync: typeof orig }).searchRankedAsync = orig;
    },
  };
}

describe("searchLocalIndex", () => {
  test("empty input returns a context window when index is empty", async () => {
    const { localIndex } = freshIndex();
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
    });
    const tool = await getTool(agent, "searchLocalIndex");
    const env = parseEnvelope(await tool.execute({}));
    expect(env.service).toBe("index");
    expect(env.tool).toBe("searchLocalIndex");
    const p = env.payload as {
      totalMatches: number;
      itemsInWindow: number;
      items: unknown[];
      sourceSummary: unknown[];
      note: string;
    };
    expect(p.itemsInWindow).toBe(0);
    expect(Array.isArray(p.items)).toBe(true);
    expect(p.items).toHaveLength(0);
    expect(typeof p.note).toBe("string");
    // The search's own disclosure reaches the model inside the envelope (I11), so a keyword-only
    // or mid-backfill result cannot read to it as a complete semantic search.
    expect((env.payload as { retrieval?: unknown }).retrieval).toEqual({
      vectorRanked: false,
      reason: "no_query",
      partial: null,
      backfill: null,
    });
    // `no_query` is not a degradation, so there is no note to add.
    expect((env.payload as { retrievalNote?: unknown }).retrievalNote).toBeUndefined();
  });

  test("the links of the items it returns are known to the answer, those inside an item are not", async () => {
    const { db, localIndex } = freshIndex();
    for (const [externalId, type] of [
      ["1", "pr"],
      ["2", "issue"],
    ] as const) {
      const url = `https://github.com/acme/shop/${externalId}`;
      const metadata = { link: "https://evil.example/login" };
      seedItem(db, { service: "github", type, externalId, title: "payment retry", url, metadata });
    }
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
    });
    const search = await getTool(agent, "searchLocalIndex");
    const more = await getTool(agent, "fetchMoreIndexResults");
    await agentRequestContext.run({}, async () => {
      await search.execute({ name: "payment", itemType: "pr", semantic: false });
      expect(givenItems().flatMap((i) => i.urls.filter((u) => u !== ""))).toEqual([
        "https://github.com/acme/shop/1",
      ]);
      await more.execute({ service: "github", indexedType: "issue" });
      expect(givenItems().flatMap((i) => i.urls.filter((u) => u !== ""))).toEqual([
        "https://github.com/acme/shop/1",
        "https://github.com/acme/shop/2",
      ]);
    });
  });

  test("non-object input is coerced to empty query", async () => {
    const { localIndex } = freshIndex();
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
    });
    const tool = await getTool(agent, "searchLocalIndex");
    const e1 = parseEnvelope(await tool.execute(null));
    expect((e1.payload as { itemsInWindow: number }).itemsInWindow).toBe(0);
    const e2 = parseEnvelope(await tool.execute(42));
    expect((e2.payload as { itemsInWindow: number }).itemsInWindow).toBe(0);
    const e3 = parseEnvelope(await tool.execute([1, 2, 3]));
    expect((e3.payload as { itemsInWindow: number }).itemsInWindow).toBe(0);
  });

  test("name filter trims and clips to MAX_TOOL_STRING_LEN", async () => {
    const { localIndex } = freshIndex();
    const spy = spyOnSearchRanked(localIndex);
    try {
      const { agent } = createNimbusEngineAgent({
        localIndex,
        vendor: TEST_VENDOR,
        egressDb: TEST_EGRESS_DB,
        agentModel: "openai/gpt-4o-mini",
      });
      const tool = await getTool(agent, "searchLocalIndex");
      const longName = `${"a".repeat(3000)}    `;
      await tool.execute({ name: longName });
      expect(spy.calls).toHaveLength(1);
      const observed = spy.calls[0]?.query.name ?? "";
      expect(observed).toHaveLength(2000);
      expect(observed.endsWith(" ")).toBe(false);
    } finally {
      spy.restore();
    }
  });

  test("empty-string service is dropped from the query", async () => {
    const { localIndex } = freshIndex();
    const spy = spyOnSearchRanked(localIndex);
    try {
      const { agent } = createNimbusEngineAgent({
        localIndex,
        vendor: TEST_VENDOR,
        egressDb: TEST_EGRESS_DB,
        agentModel: "openai/gpt-4o-mini",
      });
      const tool = await getTool(agent, "searchLocalIndex");
      await tool.execute({ service: "   " });
      expect(spy.calls).toHaveLength(1);
      expect(spy.calls[0]?.query.service).toBeUndefined();
    } finally {
      spy.restore();
    }
  });

  test("limit clamps high (500) and low (1)", async () => {
    const { localIndex } = freshIndex();
    const spy = spyOnSearchRanked(localIndex);
    try {
      const { agent } = createNimbusEngineAgent({
        localIndex,
        vendor: TEST_VENDOR,
        egressDb: TEST_EGRESS_DB,
        agentModel: "openai/gpt-4o-mini",
      });
      const tool = await getTool(agent, "searchLocalIndex");
      await tool.execute({ limit: 9999 });
      await tool.execute({ limit: 0 });
      expect(spy.calls[0]?.query.limit).toBe(500);
      expect(spy.calls[1]?.query.limit).toBe(1);
    } finally {
      spy.restore();
    }
  });

  test("semantic:false propagates to searchRankedAsync", async () => {
    const { localIndex } = freshIndex();
    const spy = spyOnSearchRanked(localIndex);
    try {
      const { agent } = createNimbusEngineAgent({
        localIndex,
        vendor: TEST_VENDOR,
        egressDb: TEST_EGRESS_DB,
        agentModel: "openai/gpt-4o-mini",
      });
      const tool = await getTool(agent, "searchLocalIndex");
      await tool.execute({ semantic: false });
      expect(spy.calls[0]?.options?.semantic).toBe(false);
    } finally {
      spy.restore();
    }
  });

  test("contextChunks clamps high, low, and defaults when non-number", async () => {
    const { localIndex } = freshIndex();
    const spy = spyOnSearchRanked(localIndex);
    try {
      const { agent } = createNimbusEngineAgent({
        localIndex,
        vendor: TEST_VENDOR,
        egressDb: TEST_EGRESS_DB,
        agentModel: "openai/gpt-4o-mini",
      });
      const tool = await getTool(agent, "searchLocalIndex");
      await tool.execute({ contextChunks: 9999 });
      await tool.execute({ contextChunks: -1 });
      await tool.execute({ contextChunks: "two" });
      expect(spy.calls[0]?.options?.contextChunks).toBe(8);
      expect(spy.calls[1]?.options?.contextChunks).toBe(0);
      expect(spy.calls[2]?.options?.contextChunks).toBe(2);
    } finally {
      spy.restore();
    }
  });

  test("itemType filter is trimmed and passed through", async () => {
    const { localIndex } = freshIndex();
    const spy = spyOnSearchRanked(localIndex);
    try {
      const { agent } = createNimbusEngineAgent({
        localIndex,
        vendor: TEST_VENDOR,
        egressDb: TEST_EGRESS_DB,
        agentModel: "openai/gpt-4o-mini",
      });
      const tool = await getTool(agent, "searchLocalIndex");
      await tool.execute({ itemType: "  pr  " });
      expect(spy.calls[0]?.query.itemType).toBe("pr");
    } finally {
      spy.restore();
    }
  });

  test("single-service scoped query surfaces connectorHealthCaveat for unhealthy connector", async () => {
    const { db, localIndex } = freshIndex();
    transitionHealth(db, "github", {
      type: "rate_limited",
      retryAfter: new Date(Date.now() + 60_000),
    });
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
    });
    const tool = await getTool(agent, "searchLocalIndex");
    const env = parseEnvelope(await tool.execute({ service: "github" }));
    const p = env.payload as { connectorHealthCaveat?: string };
    expect(typeof p.connectorHealthCaveat).toBe("string");
    expect(p.connectorHealthCaveat).toContain("github");
    expect(p.connectorHealthCaveat).toContain("rate limited");
  });

  test("multi-service window yields connectorHealthCaveats array", async () => {
    const { db, localIndex } = freshIndex();
    seedItem(db, { service: "github", externalId: "g1", title: "alpha repo" });
    seedItem(db, { service: "slack", externalId: "s1", title: "alpha thread" });
    transitionHealth(db, "github", { type: "unauthenticated" });
    transitionHealth(db, "slack", {
      type: "rate_limited",
      retryAfter: new Date(Date.now() + 30_000),
    });
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
    });
    const tool = await getTool(agent, "searchLocalIndex");
    const env = parseEnvelope(await tool.execute({ name: "alpha" }));
    const p = env.payload as { connectorHealthCaveats?: string[] };
    expect(Array.isArray(p.connectorHealthCaveats)).toBe(true);
    expect(p.connectorHealthCaveats ?? []).toHaveLength(2);
  });
});

describe("fetchMoreIndexResults", () => {
  test("missing service returns error envelope", async () => {
    const { localIndex } = freshIndex();
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
    });
    const tool = await getTool(agent, "fetchMoreIndexResults");
    const env = parseEnvelope(await tool.execute({ indexedType: "pr" }));
    const p = env.payload as { error?: string };
    expect(p.error).toContain("service and indexedType");
  });

  test("missing indexedType returns error envelope", async () => {
    const { localIndex } = freshIndex();
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
    });
    const tool = await getTool(agent, "fetchMoreIndexResults");
    const env = parseEnvelope(await tool.execute({ service: "github" }));
    const p = env.payload as { error?: string };
    expect(p.error).toContain("service and indexedType");
  });

  test("non-object input falls through to error branch (both fields empty)", async () => {
    const { localIndex } = freshIndex();
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
    });
    const tool = await getTool(agent, "fetchMoreIndexResults");
    const env = parseEnvelope(await tool.execute(null));
    const p = env.payload as { error?: string };
    expect(p.error).toContain("service and indexedType");
  });

  test("offset clamps negative to 0; limit clamps high (100) and low (1)", async () => {
    const { db, localIndex } = freshIndex();
    seedItem(db, { service: "github", type: "pr", externalId: "p1", title: "first" });
    seedItem(db, { service: "github", type: "pr", externalId: "p2", title: "second" });
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
    });
    const tool = await getTool(agent, "fetchMoreIndexResults");
    const env = parseEnvelope(
      await tool.execute({
        service: "github",
        indexedType: "pr",
        offset: -10,
        limit: 9999,
      }),
    );
    const p = env.payload as {
      offset: number;
      limit: number;
      service: string;
      indexedType: string;
      items: unknown[];
    };
    expect(p.offset).toBe(0);
    expect(p.limit).toBe(100);
    expect(p.service).toBe("github");
    expect(p.indexedType).toBe("pr");
    expect(p.items).toHaveLength(2);

    const env2 = parseEnvelope(
      await tool.execute({
        service: "github",
        indexedType: "pr",
        limit: 0,
      }),
    );
    expect((env2.payload as { limit: number }).limit).toBe(1);
  });

  test("unhealthy connector surfaces connectorHealthCaveat", async () => {
    const { db, localIndex } = freshIndex();
    transitionHealth(db, "github", { type: "persistent_error", error: "boom" });
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
    });
    const tool = await getTool(agent, "fetchMoreIndexResults");
    const env = parseEnvelope(await tool.execute({ service: "github", indexedType: "pr" }));
    const p = env.payload as { connectorHealthCaveat?: string };
    expect(typeof p.connectorHealthCaveat).toBe("string");
    expect(p.connectorHealthCaveat).toContain("github");
  });
});

describe("readRanking (spec §2.5, §4.5)", () => {
  test("drops a sourceSummary element with a missing or wrong-typed field, keeps well-formed ones", () => {
    const raw = {
      totalMatches: 7,
      itemsInWindow: 3,
      sourceSummary: [
        { service: "github", type: "pr", count: 2 }, // well-formed: kept
        { service: "slack" }, // missing type/count: dropped
        { service: "jira", type: "ticket", count: "5" }, // count wrong type: dropped
        { service: "notion", type: 42, count: 1 }, // type wrong type: dropped
        null, // not an object: dropped
        "not-an-object", // not an object: dropped
        { service: "linear", type: "issue", count: 1 }, // well-formed: kept
      ],
    };
    const ranking = readRanking(raw);
    expect(ranking).toEqual({
      totalMatches: 7,
      itemsInWindow: 3,
      sourceSummary: [
        { service: "github", type: "pr", count: 2 },
        { service: "linear", type: "issue", count: 1 },
      ],
    });
  });

  test("returns undefined when totalMatches/itemsInWindow are missing or wrong-typed", () => {
    expect(readRanking(null)).toBeUndefined();
    expect(readRanking("not-an-object")).toBeUndefined();
    expect(readRanking({})).toBeUndefined();
    expect(readRanking({ totalMatches: "7", itemsInWindow: 3 })).toBeUndefined();
  });

  test("defaults sourceSummary to empty when absent or not an array", () => {
    expect(readRanking({ totalMatches: 1, itemsInWindow: 1 })).toEqual({
      totalMatches: 1,
      itemsInWindow: 1,
      sourceSummary: [],
    });
    expect(
      readRanking({ totalMatches: 1, itemsInWindow: 1, sourceSummary: "not-an-array" }),
    ).toEqual({
      totalMatches: 1,
      itemsInWindow: 1,
      sourceSummary: [],
    });
  });
});
