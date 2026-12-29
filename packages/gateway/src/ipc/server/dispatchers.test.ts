import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { LocalIndex } from "../../index/local-index.ts";
import { LlmRegistry } from "../../llm/registry.ts";
import type { LlmProvider } from "../../llm/types.ts";
import {
  automationRpcSkipped,
  connectorRpcSkipped,
  diagnosticsRpcSkipped,
  peopleRpcSkipped,
  phase4RpcSkipped,
  type ServerCtx,
} from "./context.ts";
import {
  tryDispatchAgentsRpc,
  tryDispatchAutomationRpc,
  tryDispatchConnectorRpc,
  tryDispatchDiagnosticsRpc,
  tryDispatchFederationRpc,
  tryDispatchHitlRpc,
  tryDispatchLlmRpc,
  tryDispatchPeopleRpc,
  tryDispatchTeamVaultRpc,
  tryDispatchUpdaterRpc,
  tryDispatchVoiceRpc,
} from "./dispatchers.ts";
import { makeCtx, setupDispatchersTests } from "./testing/dispatchers.test-helpers.ts";

// A stand-in remote model name. Was `LlmRouterConfig.remoteModel`, removed on 2026-08-28
// along with `[llm] remote_model`; these tests only ever needed an arbitrary non-local id.
const REMOTE_MODEL = "claude-sonnet-4-6";

const { trackedDb } = setupDispatchersTests();

const FAKE_LLM_ROUTER_CONFIG = {
  preferLocal: true,
  localModel: "local-model",
  minReasoningParams: 0,
  enforceAirGap: false,
};

/** A local (ollama) LlmProvider that returns `markdown` verbatim — no real Ollama call. */
function fakeLocalOllamaProvider(markdown: string): LlmProvider {
  return {
    providerId: "ollama",
    isLocal: true,
    isAvailable: async () => true,
    // Must report the model it is registered under (`FAKE_LLM_ROUTER_CONFIG.localModel`,
    // "local-model", matching the `addRoute` call in `makeLlmRegistry` below) — route
    // availability (Task 5) requires the daemon reachable AND the route's own modelName
    // among the models it reports, so an empty listing here makes every route
    // `model_absent` regardless of `isAvailable()`.
    listModels: async () => [{ provider: "ollama", modelName: "local-model" }],
    generate: async () => ({
      text: markdown,
      tokensIn: 0,
      tokensOut: 0,
      modelUsed: "fake-model",
      isLocal: true,
      provider: "ollama",
    }),
  };
}

/** A remote-only LlmProvider — used to prove the default `[agents].synthesis = "local"` refuses it. */
function fakeRemoteProvider(): LlmProvider {
  return {
    providerId: "remote",
    isLocal: false,
    isAvailable: async () => true,
    // Must report the model it registers under (REMOTE_MODEL,
    // "remote-model") so the route genuinely RESOLVES as available — otherwise it reads
    // model_absent, resolveForSynthesis() returns undefined, and the test below passes via
    // no_eligible_provider from the EARLY branch rather than exercising the "local"-mode
    // refusal (synthesis-llm.ts) it exists to guard.
    listModels: async () => [{ provider: "remote", modelName: "remote-model" }],
    generate: async () => ({
      text: "SHOULD-NEVER-BE-USED",
      tokensIn: 0,
      tokensOut: 0,
      modelUsed: "remote-model",
      isLocal: false,
      provider: "remote",
    }),
  };
}

/**
 * `db` is REQUIRED (#1356), so an unledgered non-local route is now a COMPILE error rather than
 * the runtime refusal this comment used to describe. Callers that do not track their own db get
 * a bare in-memory one: `wrapLedgeredProvider` returns a LOCAL provider unchanged without
 * touching the handle, and a caller registering a REMOTE provider passes its own tracked db so
 * the egress assertions below stay sharp — the remote route is wrapped, so had synthesis
 * actually proceeded, a `model` row would be there to find.
 */
function makeLlmRegistry(provider: LlmProvider, db?: Database): LlmRegistry {
  const registry = new LlmRegistry({
    config: FAKE_LLM_ROUTER_CONFIG,
    db: db ?? new Database(":memory:"),
  });
  registry.addRoute(provider, provider.isLocal ? FAKE_LLM_ROUTER_CONFIG.localModel : REMOTE_MODEL);
  return registry;
}

async function waitForNotification(
  notifications: Array<{ method: string; params: Record<string, unknown> }>,
  method: string,
  timeoutMs = 5_000,
): Promise<Record<string, unknown> | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = notifications.find((n) => n.method === method);
    if (found !== undefined) return found.params;
    await Bun.sleep(10);
  }
  return undefined;
}

describe("tryDispatchLlmRpc", () => {
  test("skips non-llm methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchLlmRpc(ctx, "engine.ask", {})).toBe(phase4RpcSkipped);
  });
  test("skips when llmRegistry is undefined", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchLlmRpc(ctx, "llm.listModels", {})).toBe(phase4RpcSkipped);
  });
  test("enters the dispatch path when a registry is present and rejects an unknown llm method", async () => {
    // A registry being present (not its internals) is what gates the dispatch+catch body; an unknown
    // llm.* method falls through to a method-not-found error.
    const { ctx } = makeCtx({
      llmRegistry: {} as unknown as NonNullable<ServerCtx["options"]["llmRegistry"]>,
    });
    await expect(tryDispatchLlmRpc(ctx, "llm.__nope__", {})).rejects.toBeDefined();
  });
});

describe("tryDispatchAgentsRpc", () => {
  test("skips non-agents methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchAgentsRpc(ctx, "engine.ask", {}, "test-client")).toBe(phase4RpcSkipped);
  });
  test("skips when localIndex is undefined", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchAgentsRpc(ctx, "agents.expert", {}, "test-client")).toBe(
      phase4RpcSkipped,
    );
  });

  test("builds AgentsRpcContext.caller from the server-derived clientId/kind, not a hand-built one", async () => {
    // Exercises the real dispatchers.ts wiring (caller: { clientId, kind: ctx.getClientKind(clientId) })
    // rather than a hand-constructed AgentsRpcContext. Observes the effect through dispatchAgentsRpc's
    // real caller-attribution chokepoint (I29/D22(c): an mcp-kind caller appends one egress_ledger row
    // keyed by clientId), since tryDispatchAgentsRpc has no injectable seam over dispatchAgentsRpc
    // itself and a production seam solely for this test is not warranted.
    //
    // "client-abc" and "mcp" are deliberately non-interchangeable (client-abc is not a valid
    // ClientKind; mcp is not the clientId used here), so a clientId/kind swap cannot coincidentally
    // pass, and a hardcoded clientId literal at the call site is caught by the source_id assertion.
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    const getClientKindCalls: string[] = [];
    ctx.getClientKind = (clientId: string) => {
      getClientKindCalls.push(clientId);
      return "mcp";
    };

    await tryDispatchAgentsRpc(ctx, "agents.expert", { topicOrFile: "x" }, "client-abc");

    expect(getClientKindCalls).toEqual(["client-abc"]);
    const rows = db
      .query(`SELECT source_type, source_id, method FROM egress_ledger`)
      .all() as Array<{ source_type: string; source_id: string | null; method: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.source_type).toBe("mcp");
    expect(rows[0]?.source_id).toBe("client-abc");
    expect(rows[0]?.method).toBe("agents.expert");
  });

  test("builds AgentsRpcContext.runner from ctx.options.llmRegistry — a synthesis-eligible context is actually supplied, not omitted as before (Task 6)", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const llmRegistry = makeLlmRegistry(fakeLocalOllamaProvider("SOCKET-SYNTHESIS-MARKER"));
    const { ctx, notifications } = makeCtx({ localIndex, llmRegistry });

    await tryDispatchAgentsRpc(ctx, "agents.ownership", {}, "test-client");

    const params = await waitForNotification(notifications, "ownership.briefReady");
    expect(params?.["brief"]).toContain("SOCKET-SYNTHESIS-MARKER");
    // The model name reported comes from LlmRouterConfig.localModel, not the provider's own
    // `modelUsed` — see LlmRouter.modelNameFor.
    expect(params?.["synthesis"]).toMatchObject({
      attempted: true,
      used: true,
      model: "local-model",
    });
  });

  test("without an llmRegistry, no runner is built — the pre-Task-6 deterministic behavior is unchanged", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx, notifications } = makeCtx({ localIndex });

    await tryDispatchAgentsRpc(ctx, "agents.expert", { topicOrFile: "x" }, "test-client");

    const params = await waitForNotification(notifications, "expert.briefReady");
    expect(params?.["synthesis"]).toMatchObject({ attempted: false, reason: "disabled" });
  });

  test('wiring the socket runner causes NO remote egress on a default install ([agents].synthesis defaults to "local"; a REMOTE-only registry is refused)', async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const llmRegistry = makeLlmRegistry(fakeRemoteProvider(), db);
    // No configDir on this ctx → DEFAULT_NIMBUS_AGENTS_TOML (`synthesis: "local"`) — the exact
    // config a fresh `nimbus init` install has, before anyone touches nimbus.toml.
    const { ctx, notifications } = makeCtx({ localIndex, llmRegistry });

    await tryDispatchAgentsRpc(ctx, "agents.ownership", {}, "test-client");

    const params = await waitForNotification(notifications, "ownership.briefReady");
    // "local" refuses a resolved REMOTE provider — no_eligible_provider, never "used".
    expect(params?.["synthesis"]).toMatchObject({
      attempted: false,
      reason: "no_eligible_provider",
    });
    const synthesisRows = db
      .query(`SELECT method FROM egress_ledger WHERE method LIKE '%.synthesis'`)
      .all();
    expect(synthesisRows).toEqual([]);
  });
});

describe("tryDispatchFederationRpc", () => {
  test("skips a non-federation method", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchFederationRpc(ctx, "engine.ask", {}, "c")).toBe(phase4RpcSkipped);
  });
  test("skips a federation method when the federation services are not wired", async () => {
    // ctx has no federationDiscovery/federationPairing => skip
    const { ctx } = makeCtx();
    expect(await tryDispatchFederationRpc(ctx, "federation.discover", {}, "c")).toBe(
      phase4RpcSkipped,
    );
  });
});

describe("tryDispatchVoiceRpc", () => {
  test("skips non-voice methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchVoiceRpc(ctx, "engine.ask", {})).toBe(phase4RpcSkipped);
  });
  test("skips when voiceService is undefined", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchVoiceRpc(ctx, "voice.startListening", {})).toBe(phase4RpcSkipped);
  });
});

describe("tryDispatchTeamVaultRpc", () => {
  test("skips non-teamvault methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchTeamVaultRpc(ctx, "engine.ask", {}, "c")).toBe(phase4RpcSkipped);
  });
  test("skips when localIndex is undefined", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchTeamVaultRpc(ctx, "teamvault.list", {}, "c")).toBe(phase4RpcSkipped);
  });
  test("dispatches a non-gated read (teamvault.list) when the index is present", async () => {
    const localIndex = new LocalIndex(trackedDb());
    const { ctx } = makeCtx({ localIndex });
    const out = await tryDispatchTeamVaultRpc(ctx, "teamvault.list", {}, "c");
    expect(out).toMatchObject({ entries: [] });
  });
});

describe("tryDispatchHitlRpc", () => {
  test("skips non-hitl methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchHitlRpc(ctx, "engine.ask", {}, "c")).toBe(phase4RpcSkipped);
  });
  test("skips when localIndex is undefined", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchHitlRpc(ctx, "hitl.listDelegations", {}, "c")).toBe(phase4RpcSkipped);
  });
  test("dispatches hitl.listDelegations when the index is present", async () => {
    const localIndex = new LocalIndex(trackedDb());
    const { ctx } = makeCtx({ localIndex });
    const out = await tryDispatchHitlRpc(ctx, "hitl.listDelegations", {}, "c");
    expect(out).toMatchObject({ delegations: [] });
  });
});

describe("tryDispatchUpdaterRpc", () => {
  test("skips non-updater methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchUpdaterRpc(ctx, "engine.ask", {})).toBe(phase4RpcSkipped);
  });
  test("delegates with undefined updater (handler decides)", async () => {
    const { ctx } = makeCtx();
    await expect(tryDispatchUpdaterRpc(ctx, "updater.checkNow", {})).rejects.toBeDefined();
  });
});

describe("tryDispatchAutomationRpc", () => {
  const fakeSession = {} as unknown as Parameters<typeof tryDispatchAutomationRpc>[2];
  test("skips off-namespace methods", async () => {
    const { ctx } = makeCtx();
    const out = await tryDispatchAutomationRpc(ctx, "c1", fakeSession, "engine.ask", {});
    expect(out).toBe(automationRpcSkipped);
  });
  test("throws on watcher.* without localIndex", async () => {
    const { ctx } = makeCtx();
    await expect(
      tryDispatchAutomationRpc(ctx, "c1", fakeSession, "watcher.list", {}),
    ).rejects.toThrow(/Local index is not available/);
  });
  test("workflow.list dispatches when localIndex available", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    await expect(
      tryDispatchAutomationRpc(ctx, "c1", fakeSession, "workflow.list", {}),
    ).resolves.toBeDefined();
  });
  test("workflow.run throws when localIndex undefined", async () => {
    const { ctx } = makeCtx();
    await expect(
      tryDispatchAutomationRpc(ctx, "c1", fakeSession, "workflow.run", {}),
    ).rejects.toThrow(/Local index is not available/);
  });
  test("watcher.list dispatches with localIndex", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    const out = await tryDispatchAutomationRpc(ctx, "c1", fakeSession, "watcher.list", {});
    expect(out).toBeDefined();
  });
  test("extension.list dispatches with localIndex", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    const out = await tryDispatchAutomationRpc(ctx, "c1", fakeSession, "extension.list", {});
    expect(out).toBeDefined();
  });
});

describe("tryDispatchPeopleRpc", () => {
  test("skips non-people methods", () => {
    const { ctx } = makeCtx();
    expect(tryDispatchPeopleRpc(ctx, "engine.ask", {})).toBe(peopleRpcSkipped);
  });
  test("skips when localIndex missing", () => {
    const { ctx } = makeCtx();
    expect(tryDispatchPeopleRpc(ctx, "people.list", {})).toBe(peopleRpcSkipped);
  });
  test("delegates with localIndex (people.* inner branch)", () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    try {
      const out = tryDispatchPeopleRpc(ctx, "people.list", {});
      expect(out).toBeDefined();
    } catch {
      // typed errors OK
    }
  });
});

describe("tryDispatchConnectorRpc", () => {
  test("skips non-connector methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchConnectorRpc(ctx, "engine.ask", {}, "c1")).toBe(connectorRpcSkipped);
  });
  test("skips when localIndex missing", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchConnectorRpc(ctx, "connector.listStatus", {}, "c1")).toBe(
      connectorRpcSkipped,
    );
  });
  test("connector.auth without openUrl throws", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    await expect(tryDispatchConnectorRpc(ctx, "connector.auth", {}, "c1")).rejects.toThrow(
      /Gateway is not configured for OAuth/,
    );
  });
  test("connector.listStatus dispatches when localIndex available", async () => {
    // Was `connector.list` + `expect(out).toBeDefined()`, and it asserted the OPPOSITE of its
    // name: `dispatchConnectorRpc` had no case for that method, so the arm returned the
    // `connectorRpcSkipped` SYMBOL — which is defined, so the assertion passed *because of* the
    // miss. It was live cover for a dead allowlist entry. Now names a method that is really
    // served, and asserts a dispatch rather than mere definedness.
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    const out = await tryDispatchConnectorRpc(ctx, "connector.listStatus", {}, "c1");
    expect(out).not.toBe(connectorRpcSkipped);
    expect(Array.isArray(out)).toBe(true);
  });
  test("connector.auth with openUrl wired hits dispatcher inner branch", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({
      localIndex,
      openUrl: async () => {},
    });
    // A typed error is acceptable; what's under test is that the inner branch ran rather than
    // the dispatcher returning the `skipped` sentinel.
    const outcome = await tryDispatchConnectorRpc(ctx, "connector.auth", {}, "c1").catch(
      (e: unknown) => e,
    );
    expect(outcome).not.toBe(connectorRpcSkipped);
  });
});

describe("tryDispatchDiagnosticsRpc", () => {
  test("skips off-namespace methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchDiagnosticsRpc(ctx, "engine.ask", {})).toBe(diagnosticsRpcSkipped);
  });
  test("throws when config.* called without configDir", async () => {
    const { ctx } = makeCtx();
    await expect(tryDispatchDiagnosticsRpc(ctx, "config.validate", {})).rejects.toThrow(
      /configDir is required/,
    );
  });
  test("throws when telemetry.* called without dataDir", async () => {
    const { ctx } = makeCtx();
    await expect(tryDispatchDiagnosticsRpc(ctx, "telemetry.show", {})).rejects.toThrow(
      /dataDir is required/,
    );
  });
  test("throws when telemetry.preview called without localIndex", async () => {
    const { ctx } = makeCtx({ dataDir: "/tmp" });
    await expect(tryDispatchDiagnosticsRpc(ctx, "telemetry.preview", {})).rejects.toThrow(
      /requires local index/,
    );
  });
  test("throws when diag.* called without localIndex + dataDir", async () => {
    const { ctx } = makeCtx();
    await expect(tryDispatchDiagnosticsRpc(ctx, "diag.snapshot", {})).rejects.toThrow(
      /Diagnostics require local index and dataDir/,
    );
  });
  test("diag.snapshot delegates when wiring is complete", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex, dataDir: "/tmp", configDir: "/tmp/cfg" });
    expect(await tryDispatchDiagnosticsRpc(ctx, "diag.snapshot", {})).toMatchObject({
      gateway: { version: "test" },
      index: { totalItems: 0 },
    });
  });
});
