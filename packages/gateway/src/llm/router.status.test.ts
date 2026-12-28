import { describe, expect, test } from "bun:test";
import { LlmRouter, type LlmRouterConfig } from "./router.ts";
import { DEFAULT_CONFIG, makeFakeProvider, REMOTE_MODEL } from "./testing/router.test-helpers.ts";
import type { LlmProvider } from "./types.ts";

describe("LlmRouter.getStatus", () => {
  test("populates modelName from localModel for ollama", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel);
    const status = await router.getStatus();
    expect(status.classification?.modelName).toBe(DEFAULT_CONFIG.localModel);
  });

  test("populates modelName from remoteModel for remote", async () => {
    const config: LlmRouterConfig = { ...DEFAULT_CONFIG, preferLocal: false };
    const router = new LlmRouter(config);
    router.registerRoute(makeFakeProvider("remote", true), REMOTE_MODEL);
    const status = await router.getStatus();
    expect(status.classification?.modelName).toBe(REMOTE_MODEL);
  });

  test("isAvailable is true when provider is reachable", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel);
    const status = await router.getStatus();
    expect(status.agent_step?.isAvailable).toBe(true);
  });

  test("isAvailable is false when preferred provider is registered but unreachable", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", false), DEFAULT_CONFIG.localModel);
    const status = await router.getStatus();
    expect(status.classification?.isAvailable).toBe(false);
    expect(status.classification?.providerId).toBe("ollama");
  });

  test("returns undefined for task when no provider is registered at all", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    const status = await router.getStatus();
    expect(status.classification).toBeUndefined();
  });

  test("reason is prefer-local when preferLocal=true and local provider selected", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel);
    const status = await router.getStatus();
    expect(status.classification?.reason).toBe("prefer-local");
  });

  test("reason is prefer-remote when preferLocal=false and remote provider selected", async () => {
    const config: LlmRouterConfig = { ...DEFAULT_CONFIG, preferLocal: false };
    const router = new LlmRouter(config);
    router.registerRoute(makeFakeProvider("remote", true), REMOTE_MODEL);
    const status = await router.getStatus();
    expect(status.classification?.reason).toBe("prefer-remote");
  });

  test("reason is air-gap when enforceAirGap=true and local provider selected", async () => {
    const config: LlmRouterConfig = {
      ...DEFAULT_CONFIG,
      enforceAirGap: true,
      preferLocal: true,
    };
    const router = new LlmRouter(config);
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel);
    const status = await router.getStatus();
    expect(status.classification?.reason).toBe("air-gap");
  });

  test("reason is no-local-provider when preferLocal=true but only remote is registered", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("remote", true), REMOTE_MODEL);
    const status = await router.getStatus();
    expect(status.classification?.reason).toBe("no-local-provider");
  });

  test("reason is no-remote-provider when preferLocal=false but only local is registered", async () => {
    const config: LlmRouterConfig = { ...DEFAULT_CONFIG, preferLocal: false };
    const router = new LlmRouter(config);
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel);
    const status = await router.getStatus();
    expect(status.classification?.reason).toBe("no-remote-provider");
  });

  test("returns all four task types", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel);
    const status = await router.getStatus();
    expect(Object.keys(status).sort((a, b) => a.localeCompare(b))).toEqual([
      "agent_step",
      "classification",
      "reasoning",
      "summarisation",
    ]);
  });

  test("reports the fallback generate() would use when the preferred provider is down", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", false), DEFAULT_CONFIG.localModel);
    router.registerRoute(makeFakeProvider("remote", true), REMOTE_MODEL);
    const status = await router.getStatus();
    expect(status.classification?.providerId).toBe("ollama");
    expect(status.classification?.isAvailable).toBe(false);
    expect(status.classification?.fallback).toEqual({
      providerId: "remote",
      modelName: REMOTE_MODEL,
    });
  });

  test("reports a SAME-provider fallback — two routes on one provider is the normal case", async () => {
    // The bug this pins: the fallback was suppressed whenever it shared a `providerId` with
    // the preferred route. Once the key became `(provider, model)`, that describes the most
    // ordinary setup there is — two models on one Ollama daemon — so `ollama/qwen3:8b` down
    // and `ollama/gemma3:12b` answering in its place was never reported at all. The status
    // said "unavailable" and stopped, while `generate()` was quietly succeeding elsewhere.
    const daemon: LlmProvider = {
      providerId: "ollama",
      isLocal: true,
      isAvailable: async () => true,
      // The daemon is UP but has only ever pulled gemma3:12b, so `qwen3:8b` is
      // `model_absent` — a same-provider, different-model failure, which is precisely the
      // case a providerId comparison cannot express.
      listModels: async () => [{ provider: "ollama", modelName: "gemma3:12b" }],
      generate: async () => ({
        text: "x",
        tokensIn: 1,
        tokensOut: 1,
        modelUsed: "gemma3:12b",
        isLocal: true,
        provider: "ollama",
      }),
    };
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(daemon, "qwen3:8b");
    router.registerRoute(daemon, "gemma3:12b");
    const status = await router.getStatus();
    expect(status.classification?.modelName).toBe("qwen3:8b");
    expect(status.classification?.isAvailable).toBe(false);
    expect(status.classification?.fallback).toEqual({
      providerId: "ollama",
      modelName: "gemma3:12b",
    });
  });

  test("no fallback when the preferred provider is available", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel);
    router.registerRoute(makeFakeProvider("remote", true), REMOTE_MODEL);
    const status = await router.getStatus();
    expect(status.classification?.isAvailable).toBe(true);
    expect(status.classification?.fallback).toBeUndefined();
  });

  test("no fallback when the preferred is down and nothing else is available", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", false), DEFAULT_CONFIG.localModel);
    const status = await router.getStatus();
    expect(status.classification?.isAvailable).toBe(false);
    expect(status.classification?.fallback).toBeUndefined();
  });

  test("reason is local-below-reasoning-floor when local exists but misses the floor", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel, {
      parameterCount: 1,
    });
    router.registerRoute(makeFakeProvider("remote", true), REMOTE_MODEL);
    const status = await router.getStatus();
    // reasoning carries a capability floor; ollama (1B < minReasoningParams) is skipped → remote.
    expect(status.reasoning?.providerId).toBe("remote");
    expect(status.reasoning?.reason).toBe("local-below-reasoning-floor");
    // classification has no floor, so ollama is still the local pick there.
    expect(status.classification?.providerId).toBe("ollama");
    expect(status.classification?.reason).toBe("prefer-local");
  });

  test("probes each provider's availability at most once across all four tasks", async () => {
    let ollamaProbes = 0;
    const ollama: LlmProvider = {
      ...makeFakeProvider("ollama", true),
      isAvailable: async () => {
        ollamaProbes += 1;
        return true;
      },
    };
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(ollama, DEFAULT_CONFIG.localModel);
    await router.getStatus();
    expect(ollamaProbes).toBe(1);
  });
});
