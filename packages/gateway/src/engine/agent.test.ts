import { describe, expect, test } from "bun:test";
import { insertPerson } from "../people/person-store.ts";
import { createNimbusEngineAgent } from "./agent.ts";
import {
  fakeMemoryStore,
  getTool,
  parseEnvelope,
  setupAgentTests,
  TEST_EGRESS_DB,
  TEST_VENDOR,
} from "./testing/agent.test-helpers.ts";

const scene = setupAgentTests();
const { freshIndex } = scene;

describe("createNimbusEngineAgent — construction", () => {
  test("constructs Mastra + Agent with read-only tools", () => {
    const { localIndex } = freshIndex();
    const { mastra, agent, agentsByName } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
    });
    expect(mastra).toBeDefined();
    expect(agent.id).toBe("nimbus-q1");
    expect(agentsByName.devops.id).toBe("nimbus-devops");
    expect(agentsByName.research.id).toBe("nimbus-research");
  });

  test("BUG-007: every agent's instructions tell the LLM to call the tool, not ask for in-chat confirmation", async () => {
    const { localIndex } = freshIndex();
    const { agentsByName } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
    });
    for (const a of [agentsByName.nimbus, agentsByName.devops, agentsByName.research]) {
      const rendered = await a.getInstructions();
      const text = typeof rendered === "string" ? rendered : JSON.stringify(rendered);
      expect(text).toContain("consent gate");
      expect(text).toContain("call the tool");
      expect(text).not.toMatch(/ask (?:the user )?for confirmation/i);
      expect(text).not.toMatch(/are you sure\?/i);
    }
  });

  test("session memory hint is added when sessionMemoryStore is supplied", async () => {
    const { localIndex } = freshIndex();
    const { agentsByName } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
      sessionMemoryStore: fakeMemoryStore(),
    });
    const rendered = await agentsByName.nimbus.getInstructions();
    const text = typeof rendered === "string" ? rendered : JSON.stringify(rendered);
    expect(text).toContain("recallSessionMemory");
  });
});

describe("toMastraModelId (via agentModel)", () => {
  test("already-prefixed id passes through", () => {
    const { localIndex } = freshIndex();
    expect(() =>
      createNimbusEngineAgent({
        localIndex,
        vendor: TEST_VENDOR,
        egressDb: TEST_EGRESS_DB,
        agentModel: "openai/gpt-4o-mini",
      }),
    ).not.toThrow();
  });

  test("bare Claude id is accepted (prefixed internally)", () => {
    const { localIndex } = freshIndex();
    expect(() =>
      createNimbusEngineAgent({
        localIndex,
        vendor: TEST_VENDOR,
        egressDb: TEST_EGRESS_DB,
        agentModel: "claude-sonnet-4-6",
      }),
    ).not.toThrow();
  });

  test.each([
    ["a bare gpt id", "gpt-4o-mini"],
    ["a bare o3 id", "o3-mini"],
    ["an unknown family (passed through unmodified)", "llama-3"],
  ])("accepts %s", (_label, agentModel) => {
    const { localIndex } = freshIndex();
    expect(() =>
      createNimbusEngineAgent({
        localIndex,
        vendor: TEST_VENDOR,
        egressDb: TEST_EGRESS_DB,
        agentModel,
      }),
    ).not.toThrow();
  });
});

describe("traverseGraph", () => {
  test("missing entityId returns error envelope", async () => {
    const { localIndex } = freshIndex();
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
    });
    const tool = await getTool(agent, "traverseGraph");
    const env = parseEnvelope(await tool.execute({}));
    const p = env.payload as { error?: string };
    expect(p.error).toContain("entityId");
  });

  test("whitespace-only entityId returns error envelope", async () => {
    const { localIndex } = freshIndex();
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
    });
    const tool = await getTool(agent, "traverseGraph");
    const env = parseEnvelope(await tool.execute({ entityId: "   " }));
    expect((env.payload as { error?: string }).error).toContain("entityId");
  });

  test("valid call delegates to localIndex.traverseGraph; clamps depth and accepts relationTypes", async () => {
    const { localIndex } = freshIndex();
    const calls: Array<{ ref: string; opts: { depth?: number; relationTypes?: string[] } }> = [];
    const orig = localIndex.traverseGraph.bind(localIndex);
    (
      localIndex as unknown as {
        traverseGraph: (ref: string, opts: unknown) => unknown;
      }
    ).traverseGraph = (ref: string, opts: unknown) => {
      const o = opts as { depth?: number; relationTypes?: string[] };
      calls.push({ ref, opts: o });
      return orig(ref, o);
    };
    try {
      const { agent } = createNimbusEngineAgent({
        localIndex,
        vendor: TEST_VENDOR,
        egressDb: TEST_EGRESS_DB,
        agentModel: "openai/gpt-4o-mini",
      });
      const tool = await getTool(agent, "traverseGraph");
      await tool.execute({
        entityId: "github:foo/bar#1",
        depth: 99,
        relationTypes: ["authored", "linked"],
      });
      await tool.execute({
        entityId: "github:foo/bar#1",
        depth: -1,
        relationTypes: "not-an-array",
      });
      expect(calls[0]?.opts.depth).toBe(8);
      expect(calls[0]?.opts.relationTypes).toEqual(["authored", "linked"]);
      expect(calls[1]?.opts.depth).toBe(0);
      expect(calls[1]?.opts.relationTypes).toBeUndefined();
    } finally {
      (localIndex as unknown as { traverseGraph: typeof orig }).traverseGraph = orig;
    }
  });
});

describe("resolvePerson", () => {
  test("empty query returns error envelope", async () => {
    const { localIndex } = freshIndex();
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
    });
    const tool = await getTool(agent, "resolvePerson");
    const env = parseEnvelope(await tool.execute({}));
    const p = env.payload as { candidates: unknown[]; error?: string };
    expect(p.candidates).toEqual([]);
    expect(p.error).toContain("non-empty string");
  });

  test("whitespace-only query returns error envelope", async () => {
    const { localIndex } = freshIndex();
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
    });
    const tool = await getTool(agent, "resolvePerson");
    const env = parseEnvelope(await tool.execute({ query: "   " }));
    expect((env.payload as { error?: string }).error).toContain("non-empty string");
  });

  test("returns matching person candidates", async () => {
    const { db, localIndex } = freshIndex();
    insertPerson(db, {
      id: "person:alice",
      displayName: "Alice Example",
      canonicalEmail: "alice@example.com",
      githubLogin: "alice-gh",
      gitlabLogin: null,
      slackHandle: null,
      linearMemberId: null,
      jiraAccountId: null,
      notionUserId: null,
      bitbucketUuid: null,
      microsoftUserId: null,
      discordUserId: null,
      linked: true,
      metadata: {},
    });
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
    });
    const tool = await getTool(agent, "resolvePerson");
    const env = parseEnvelope(await tool.execute({ query: "alice" }));
    const p = env.payload as {
      candidates: Array<{ id: string; displayName: string | null; githubLogin: string | null }>;
    };
    expect(p.candidates.length).toBeGreaterThanOrEqual(1);
    const hit = p.candidates.find((c) => c.id === "person:alice");
    expect(hit?.displayName).toBe("Alice Example");
    expect(hit?.githubLogin).toBe("alice-gh");
  });
});

describe("listConnectors", () => {
  test("empty sync_state returns the static fallback (filesystem + catalog)", async () => {
    const { localIndex } = freshIndex();
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
    });
    const tool = await getTool(agent, "listConnectors");
    const env = parseEnvelope(await tool.execute({}));
    const p = env.payload as { connectors: string[] };
    expect(Array.isArray(p.connectors)).toBe(true);
    expect(p.connectors).toContain("filesystem");
    expect(p.connectors).toContain("github");
    expect(p.connectors).not.toContain("google_photos");
  });

  test("rows in sync_state are merged with filesystem; empty connector_id filtered out", async () => {
    const { db, localIndex } = freshIndex();
    localIndex.recordSync("custom-extension", "tok");
    localIndex.recordSync("github", "tok2");
    db.run(
      "INSERT OR IGNORE INTO sync_state (connector_id, last_sync_at, next_sync_token) VALUES ('', NULL, NULL)",
    );
    db.run(
      "INSERT OR IGNORE INTO sync_state (connector_id, last_sync_at, next_sync_token) VALUES ('google_photos', NULL, NULL)",
    );
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
    });
    const tool = await getTool(agent, "listConnectors");
    const env = parseEnvelope(await tool.execute({}));
    const p = env.payload as { connectors: string[] };
    expect(p.connectors).toContain("filesystem");
    expect(p.connectors).toContain("custom-extension");
    expect(p.connectors).toContain("github");
    expect(p.connectors).not.toContain("");
    // Kept for its items or its sign-in, but it is no connector the model may name.
    expect(p.connectors).not.toContain("google_photos");
  });

  test("query throw triggers static-fallback catch branch", async () => {
    const { db, localIndex } = freshIndex();
    const { agent } = createNimbusEngineAgent({
      localIndex,
      vendor: TEST_VENDOR,
      egressDb: TEST_EGRESS_DB,
      agentModel: "openai/gpt-4o-mini",
    });
    db.close();
    const tool = await getTool(agent, "listConnectors");
    const env = parseEnvelope(await tool.execute({}));
    const p = env.payload as { connectors: string[] };
    expect(p.connectors).toContain("filesystem");
    expect(p.connectors).toContain("github");
    scene.localIndexHandle = undefined;
  });
});
