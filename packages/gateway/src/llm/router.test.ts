import { describe, expect, test } from "bun:test";
import { NoLlmProviderError } from "./provider-error.ts";
import { LlmRouter, type LlmRouterConfig, midTruncate } from "./router.ts";
import {
  DEFAULT_CONFIG,
  makeFakeProvider,
  makeFakeRouteProvider,
  REMOTE_MODEL,
} from "./testing/router.test-helpers.ts";
import type { LlmProvider } from "./types.ts";

describe("LlmRouter.selectProvider", () => {
  test("returns ollama when preferLocal=true and ollama is available", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel);
    router.registerRoute(makeFakeProvider("remote", true), REMOTE_MODEL);
    const provider = await router.selectProvider("agent_step");
    expect(provider?.providerId).toBe("ollama");
  });

  test("falls back to remote when local unavailable and enforceAirGap=false", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", false), DEFAULT_CONFIG.localModel);
    router.registerRoute(makeFakeProvider("remote", true), REMOTE_MODEL);
    const provider = await router.selectProvider("agent_step");
    expect(provider?.providerId).toBe("remote");
  });

  test("returns undefined when all providers unavailable", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", false), DEFAULT_CONFIG.localModel);
    const provider = await router.selectProvider("classification");
    expect(provider).toBeUndefined();
  });

  test("enforceAirGap=true never returns remote provider", async () => {
    const config: LlmRouterConfig = { ...DEFAULT_CONFIG, enforceAirGap: true };
    const router = new LlmRouter(config);
    router.registerRoute(makeFakeProvider("ollama", false), DEFAULT_CONFIG.localModel);
    router.registerRoute(makeFakeProvider("remote", true), REMOTE_MODEL);
    const provider = await router.selectProvider("reasoning");
    expect(provider).toBeUndefined();
  });

  test("enforceAirGap=true returns local when available", async () => {
    const config: LlmRouterConfig = { ...DEFAULT_CONFIG, enforceAirGap: true };
    const router = new LlmRouter(config);
    router.registerRoute(makeFakeProvider("llamacpp", true), DEFAULT_CONFIG.localModel);
    const provider = await router.selectProvider("reasoning");
    expect(provider?.providerId).toBe("llamacpp");
  });

  test("preferLocal=false prefers remote over local", async () => {
    const config: LlmRouterConfig = { ...DEFAULT_CONFIG, preferLocal: false };
    const router = new LlmRouter(config);
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel);
    router.registerRoute(makeFakeProvider("remote", true), REMOTE_MODEL);
    const provider = await router.selectProvider("classification");
    expect(provider?.providerId).toBe("remote");
  });

  test("per-call preferLocal override prefers local even when config prefers remote", async () => {
    const config: LlmRouterConfig = { ...DEFAULT_CONFIG, preferLocal: false };
    const router = new LlmRouter(config);
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel);
    router.registerRoute(makeFakeProvider("remote", true), REMOTE_MODEL);
    const overridden = await router.selectProvider("reasoning", { preferLocal: true });
    expect(overridden?.providerId).toBe("ollama");
    // No override: falls back to config, which prefers remote — proves the override is per-call.
    const unoverridden = await router.selectProvider("reasoning");
    expect(unoverridden?.providerId).toBe("remote");
  });

  test("per-call preferLocal override falls back to remote when no local provider is available", async () => {
    const config: LlmRouterConfig = { ...DEFAULT_CONFIG, preferLocal: false };
    const router = new LlmRouter(config);
    router.registerRoute(makeFakeProvider("remote", true), REMOTE_MODEL);
    const provider = await router.selectProvider("reasoning", { preferLocal: true });
    expect(provider?.providerId).toBe("remote");
  });
});

describe("LlmRouter.generate", () => {
  test("delegates to selected provider and returns result", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel);
    const result = await router.generate({ task: "agent_step", prompt: "hello" });
    expect(result.provider).toBe("ollama");
    expect(result.text).toBe("response from ollama");
  });

  test("throws when no provider is available", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    await expect(router.generate({ task: "classification", prompt: "test" })).rejects.toThrow(
      "No LLM provider available",
    );
  });

  test("throws a typed NoLlmProviderError (zero eligible routes), not a bare Error", async () => {
    // A typed class, not just the same message, is what lets `agentErrorFromCaughtError`
    // (`engine/gateway-agent-error.ts`) recognise "there was nothing to call" by `instanceof`
    // and map it to the guided NO_LLM_SENTINEL message instead of it surfacing raw to the CLI.
    const router = new LlmRouter(DEFAULT_CONFIG);
    let caught: unknown;
    try {
      await router.generate({ task: "agent_step", prompt: "test" });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(NoLlmProviderError);
    expect((caught as NoLlmProviderError).task).toBe("agent_step");
    // The message stays byte-identical to what the bare `Error` used to carry — other tests
    // (`engine/router.test.ts`, `llm/base-url-locality.test.ts`) still match on this exact text.
    expect((caught as Error).message).toBe("No LLM provider available for task: agent_step");
  });
});

describe("LlmRouter capability floor", () => {
  test("skips provider below minReasoningParams for reasoning task", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel, {
      parameterCount: 3,
    });
    router.registerRoute(makeFakeProvider("remote", true), REMOTE_MODEL);
    const provider = await router.selectProvider("reasoning");
    expect(provider?.providerId).toBe("remote");
  });

  test("selects provider at or above minReasoningParams for reasoning task", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel, {
      parameterCount: 13,
    });
    const provider = await router.selectProvider("reasoning");
    expect(provider?.providerId).toBe("ollama");
  });

  test("does not apply capability floor to classification task", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel, {
      parameterCount: 1,
    });
    const provider = await router.selectProvider("classification");
    expect(provider?.providerId).toBe("ollama");
  });

  test("skips small provider for agent_step, falls back to remote", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel, {
      parameterCount: 3,
    });
    router.registerRoute(makeFakeProvider("remote", true), REMOTE_MODEL);
    const provider = await router.selectProvider("agent_step");
    expect(provider?.providerId).toBe("remote");
  });
});

function makeCaptureProvider(
  id: "ollama" | "llamacpp" | "remote",
  available: boolean,
  captured: { prompt: string },
  // Defaults to the model callers register this id under via `registerRoute` below
  // (localModel/remoteModel); a caller using an explicit model name (e.g. "small"/"big"
  // below) passes it here too, so the model-aware availability probe matches what was
  // registered.
  models: string[] = [id === "remote" ? REMOTE_MODEL : DEFAULT_CONFIG.localModel],
): LlmProvider {
  return {
    providerId: id,
    isLocal: id !== "remote",
    isAvailable: async () => available,
    listModels: async () => models.map((m) => ({ provider: id, modelName: m })),
    generate: async (opts) => {
      captured.prompt = opts.prompt;
      return {
        text: `response from ${id}`,
        tokensIn: 1,
        tokensOut: 1,
        modelUsed: id,
        isLocal: id !== "remote",
        provider: id,
      };
    },
  };
}

describe("LlmRouter context window overflow", () => {
  test("mid-truncates prompt for summarisation when it exceeds context window", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    const captured = { prompt: "" };
    router.registerRoute(makeCaptureProvider("ollama", true, captured), DEFAULT_CONFIG.localModel, {
      contextWindow: 100,
    });
    const longPrompt = "x".repeat(500);
    await router.generate({ task: "summarisation", prompt: longPrompt });
    expect(captured.prompt).toContain("[...truncated...]");
    expect(captured.prompt.length).toBeLessThan(longPrompt.length);
  });

  test("falls back to remote for reasoning when local context window overflows", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    const captured = { prompt: "" };
    router.registerRoute(
      makeCaptureProvider("ollama", true, { prompt: "" }),
      DEFAULT_CONFIG.localModel,
      {
        contextWindow: 100,
      },
    );
    router.registerRoute(makeCaptureProvider("remote", true, captured), REMOTE_MODEL);
    const longPrompt = "x".repeat(500);
    await router.generate({ task: "reasoning", prompt: longPrompt });
    expect(captured.prompt).toBe(longPrompt);
  });

  test("truncates onto the local route for reasoning overflow when air-gap is enforced and no fallback route fits", async () => {
    // Old behavior (pre-route-walk) threw unconditionally here, even though there was no
    // remote route registered to "prevent" reaching. The route walk correctly finds no
    // fitting fallback (the only route IS the overflowing one) and truncates, same as the
    // non-air-gapped case would with no other route registered.
    const config: LlmRouterConfig = { ...DEFAULT_CONFIG, enforceAirGap: true };
    const router = new LlmRouter(config);
    const captured = { prompt: "" };
    router.registerRoute(makeCaptureProvider("ollama", true, captured), DEFAULT_CONFIG.localModel, {
      contextWindow: 100,
    });
    const longPrompt = "x".repeat(500);
    const result = await router.generate({ task: "reasoning", prompt: longPrompt });
    expect(captured.prompt).toContain("[...truncated...]");
    expect(result.provider).toBe("ollama");
  });

  test("falls through to a route whose context window fits", async () => {
    // Each route gets a DISTINCT provider instance with its own capture object.
    // `makeFakeRouteProvider`'s generate() ignores its input and always returns fixed text
    // keyed on provider id, so with two same-id routes it cannot tell "walked to the fitting
    // route" apart from "truncated on the original" — only asserting on what each instance
    // actually received can.
    // Both routes share providerId "ollama" but are DISTINCT provider instances, which is
    // what `RouteAvailabilityProbe` keys its cache on — so each is probed against its own
    // model list and the default (production) TTLs are what run here. No zero-TTL probe is
    // injected: a guarantee verified only under a TTL production never uses is not verified.
    const router = new LlmRouter({ ...DEFAULT_CONFIG, preferLocal: true });
    const smallCaptured = { prompt: "" };
    const bigCaptured = { prompt: "" };
    router.registerRoute(makeCaptureProvider("ollama", true, smallCaptured, ["small"]), "small", {
      contextWindow: 100,
    });
    router.registerRoute(makeCaptureProvider("ollama", true, bigCaptured, ["big"]), "big", {
      contextWindow: 100_000,
    });
    const longPrompt = "x".repeat(40_000); // ~10k tokens: overflows "small", fits "big"
    await router.generate({ task: "reasoning", prompt: longPrompt });
    expect(bigCaptured.prompt).toBe(longPrompt); // walked to the fitting route, untruncated
    expect(smallCaptured.prompt).toBe(""); // the small route was never invoked
  });

  test("air-gap still refuses a non-local route on overflow", async () => {
    const router = new LlmRouter({ ...DEFAULT_CONFIG, enforceAirGap: true });
    router.registerRoute(makeFakeRouteProvider("ollama", true, true, ["small"]), "small", {
      contextWindow: 100,
    });
    router.registerRoute(makeFakeRouteProvider("gemini", false, true, ["big"]), "big", {
      contextWindow: 100_000,
    });
    // Must truncate onto the local route, never reach the remote one.
    const result = await router.generate({ task: "reasoning", prompt: "x".repeat(40_000) });
    expect(result.provider).toBe("ollama");
  });

  test("short prompt within context window is not truncated", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    const captured = { prompt: "" };
    router.registerRoute(makeCaptureProvider("ollama", true, captured), DEFAULT_CONFIG.localModel, {
      contextWindow: 1000,
    });
    const shortPrompt = "hello world";
    await router.generate({ task: "summarisation", prompt: shortPrompt });
    expect(captured.prompt).toBe(shortPrompt);
  });
});

describe("midTruncate", () => {
  test("returns string unchanged when shorter than maxChars", () => {
    expect(midTruncate("hello", 100)).toBe("hello");
  });

  test("returns string unchanged at exactly maxChars", () => {
    const text = "a".repeat(10);
    expect(midTruncate(text, 10)).toBe(text);
  });

  test("inserts truncation marker and keeps first and last halves", () => {
    const text = "A".repeat(20) + "B".repeat(20);
    const result = midTruncate(text, 20);
    expect(result).toContain("[...truncated...]");
    expect(result.startsWith("A".repeat(10))).toBe(true);
    expect(result.endsWith("B".repeat(10))).toBe(true);
  });
});

describe("LlmRouter.resolveForSynthesis", () => {
  test("a LOCAL provider kind resolves isLocal: true — via the REAL provider.isLocal, not a stub", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel);
    const resolved = await router.resolveForSynthesis();
    // This is the security-relevant assertion: `isLocal` comes from the resolved route's
    // REAL `provider.isLocal`, never from a caller-supplied flag — a caller deciding
    // `[agents].synthesis = "local"` vs egress-ledgering trusts THIS value.
    expect(resolved).toEqual({
      providerId: "ollama",
      modelName: DEFAULT_CONFIG.localModel,
      isLocal: true,
    });
  });

  test("a REMOTE provider kind resolves isLocal: false", async () => {
    const config: LlmRouterConfig = { ...DEFAULT_CONFIG, preferLocal: false };
    const router = new LlmRouter(config);
    router.registerRoute(makeFakeProvider("remote", true), REMOTE_MODEL);
    const resolved = await router.resolveForSynthesis();
    expect(resolved).toEqual({
      providerId: "remote",
      modelName: REMOTE_MODEL,
      isLocal: false,
    });
  });

  test("llamacpp (the second local provider kind) also resolves isLocal: true", async () => {
    const config: LlmRouterConfig = { ...DEFAULT_CONFIG, enforceAirGap: true };
    const router = new LlmRouter(config);
    router.registerRoute(makeFakeProvider("llamacpp", true), DEFAULT_CONFIG.localModel);
    const resolved = await router.resolveForSynthesis();
    expect(resolved?.isLocal).toBe(true);
  });

  test("returns undefined when no provider is available, exactly like selectProvider", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", false), DEFAULT_CONFIG.localModel);
    const resolved = await router.resolveForSynthesis();
    expect(resolved).toBeUndefined();
  });

  test("honors the reasoning capability floor, same as selectProvider('reasoning')", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel, {
      parameterCount: 1,
    });
    router.registerRoute(makeFakeProvider("remote", true), REMOTE_MODEL);
    const resolved = await router.resolveForSynthesis();
    expect(resolved?.providerId).toBe("remote");
  });

  test("an explicit preferLocal argument overrides config.preferLocal for this call only", async () => {
    // The whole point of the `preferLocal` parameter: with config.preferLocal = false, a bare
    // resolveForSynthesis() call still reads that config (remote-first priority) and resolves the
    // remote provider even though a healthy local one is registered — but a caller (agent brief
    // synthesis) that passes `true` explicitly gets the local provider instead, regardless of the
    // config default. Both providers are AVAILABLE here, so only priority order decides which one
    // is picked.
    const config: LlmRouterConfig = { ...DEFAULT_CONFIG, preferLocal: false };
    const router = new LlmRouter(config);
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel);
    router.registerRoute(makeFakeProvider("remote", true), REMOTE_MODEL);

    const viaConfigDefault = await router.resolveForSynthesis();
    expect(viaConfigDefault).toEqual({
      providerId: "remote",
      modelName: REMOTE_MODEL,
      isLocal: false,
    });

    const viaExplicitTrue = await router.resolveForSynthesis(true);
    expect(viaExplicitTrue).toEqual({
      providerId: "ollama",
      modelName: DEFAULT_CONFIG.localModel,
      isLocal: true,
    });
  });
});

describe("LlmRouter.generateMarkdown", () => {
  test("invokes the EXACT resolved provider and returns its generated text", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel);
    const resolved = await router.resolveForSynthesis();
    if (resolved === undefined) throw new Error("expected a resolved provider");
    const markdown = await router.generateMarkdown("write a brief", resolved);
    expect(markdown).toBe("response from ollama");
  });

  test("throws when the resolved provider is no longer registered", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel);
    const resolved = await router.resolveForSynthesis();
    if (resolved === undefined) throw new Error("expected a resolved provider");
    // The provider that answered resolveForSynthesis() is no longer registered by the time
    // generateMarkdown() is called (e.g. hot-unregistered between the two calls).
    const router2 = new LlmRouter(DEFAULT_CONFIG);
    await expect(router2.generateMarkdown("prompt", resolved)).rejects.toThrow(
      'LLM provider "ollama" is no longer registered',
    );
  });

  test("passes the prompt through to the underlying provider's generate() call", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    const captured = { prompt: "" };
    router.registerRoute(makeCaptureProvider("ollama", true, captured), DEFAULT_CONFIG.localModel);
    const resolved = await router.resolveForSynthesis();
    if (resolved === undefined) throw new Error("expected a resolved provider");
    await router.generateMarkdown("the exact prompt text", resolved);
    expect(captured.prompt).toBe("the exact prompt text");
  });
});
