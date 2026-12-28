import { describe, expect, test } from "bun:test";
import { LlmProviderError } from "./provider-error.ts";
import { LlmRouter, type LlmRouterConfig } from "./router.ts";
import { DEFAULT_CONFIG, makeFakeRouteProvider } from "./testing/router.test-helpers.ts";
import type { LlmProvider } from "./types.ts";

describe("LlmRouter route registration", () => {
  test("two models on ONE runtime both survive registration", async () => {
    // RED-PROVE: on the pre-refactor Map<LlmProviderKind, LlmProvider> the second
    // register overwrote the first, so this asserted 1 where it should assert 2.
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeRouteProvider("ollama", true, true), "qwen3:8b");
    router.registerRoute(makeFakeRouteProvider("ollama", true, true), "gemma3:12b");

    const ids = router
      .routes()
      .map((r) => r.routeId)
      .sort();
    expect(ids).toEqual(["ollama/gemma3:12b", "ollama/qwen3:8b"]);
  });

  test("a route is addressable by its id", () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeRouteProvider("ollama", true, true), "qwen3:8b");
    expect(router.routeFor("ollama/qwen3:8b")?.modelName).toBe("qwen3:8b");
    expect(router.routeFor("ollama/nope")).toBeUndefined();
  });

  test("re-registering the SAME routeId replaces it rather than duplicating", () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeRouteProvider("ollama", true, true), "qwen3:8b");
    router.registerRoute(makeFakeRouteProvider("ollama", true, true), "qwen3:8b", {
      parameterCount: 8,
    });
    expect(router.routes()).toHaveLength(1);
    expect(router.routes()[0]?.meta.parameterCount).toBe(8);
  });

  test("selectProvider prefers a local route when preferLocal=true", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(
      makeFakeRouteProvider("gemini", false, true, ["gemini-2.5-pro"]),
      "gemini-2.5-pro",
    );
    router.registerRoute(makeFakeRouteProvider("ollama", true, true, ["qwen3:8b"]), "qwen3:8b");
    const provider = await router.selectProvider("agent_step");
    expect(provider?.providerId).toBe("ollama");
  });

  test("enforceAirGap skips every non-local route, whatever its id", async () => {
    const router = new LlmRouter({ ...DEFAULT_CONFIG, enforceAirGap: true });
    // The model list is supplied and matches, so the ONLY thing that can make this
    // route unavailable is the air-gap skip itself — without this the route would
    // read as model_absent regardless of enforceAirGap, and the test would pass for
    // the wrong reason.
    router.registerRoute(
      makeFakeRouteProvider("gemini", false, true, ["gemini-2.5-pro"]),
      "gemini-2.5-pro",
    );
    // A vendor id this code has never seen must still be refused, because isLocal
    // is declared false — not because "gemini" is on a list somewhere.
    const provider = await router.selectProvider("agent_step");
    expect(provider).toBeUndefined();
  });

  test("the unnamed tail after route_priority still honours preferLocal", async () => {
    const router = new LlmRouter({
      ...DEFAULT_CONFIG,
      preferLocal: true,
      routePriority: ["gemini/gemini-2.5-pro"], // an explicit remote FIRST choice
    });
    router.registerRoute(makeFakeRouteProvider("gemini", false, true), "gemini-2.5-pro");
    router.registerRoute(makeFakeRouteProvider("xai", false, true), "grok-4");
    router.registerRoute(makeFakeRouteProvider("ollama", true, true), "qwen3:8b");
    // Registration order puts xai (remote) before ollama (local); preferLocal must
    // reorder the tail so the local route is tried before the unranked remote one.
    const ids = (router as unknown as { orderedRoutes(p?: boolean): { routeId: string }[] })
      .orderedRoutes(true)
      .map((r) => r.routeId);
    expect(ids).toEqual(["gemini/gemini-2.5-pro", "ollama/qwen3:8b", "xai/grok-4"]);
  });

  test("selectRoute returns the full ModelRoute, not just the provider", async () => {
    const router = new LlmRouter(DEFAULT_CONFIG);
    router.registerRoute(makeFakeRouteProvider("ollama", true, true, ["qwen3:8b"]), "qwen3:8b");
    const route = await router.selectRoute("reasoning");
    expect(route?.modelName).toBe("qwen3:8b");
    expect(route?.routeId).toBe("ollama/qwen3:8b");
    expect(route?.provider.providerId).toBe("ollama");
  });

  test("the walk falls THROUGH a route whose model is not pulled", async () => {
    // Without per-route (model-aware) availability this stops at the first route and
    // returns it, because the daemon is up even though the configured model was never
    // pulled. That is the whole defect this task fixes.
    //
    // Both routes share providerId "ollama" but are DISTINCT provider instances — which is
    // what the availability probe keys its cache on — so each check re-lists against its
    // OWN fake, exactly as two real daemons would answer. Deliberately runs on the default
    // (production) TTLs rather than an injected zero-TTL probe.
    const absent = makeFakeRouteProvider("ollama", true, true, ["other"]);
    const present = makeFakeRouteProvider("ollama", true, true, ["present"]);
    const router = new LlmRouter({
      ...DEFAULT_CONFIG,
      routePriority: ["ollama/missing", "ollama/present"],
    });
    router.registerRoute(absent, "missing");
    router.registerRoute(present, "present");
    const chosen = await router.selectRoute("reasoning");
    expect(chosen?.modelName).toBe("present");
  });
});

describe("generate-time route fallback", () => {
  // Slice 2b §6.4. Cloud adapters answer availability OFFLINE, so a remote route reports
  // available whatever the network is doing. Without a walk, `route_priority = [remote, local]`
  // with no internet becomes a hard failure even with a healthy local model next in line -- while
  // the roadmap row this serves promises "with local fallback".
  const CFG: LlmRouterConfig = {
    preferLocal: false,
    localModel: "local-model",
    minReasoningParams: 0,
    enforceAirGap: false,
    routePriority: ["remote/remote-model", "ollama/local-model"],
  };

  function provider(
    id: "ollama" | "remote",
    modelName: string,
    generate: () => Promise<never> | Promise<{ text: string }>,
  ): LlmProvider {
    return {
      providerId: id,
      isLocal: id !== "remote",
      isAvailable: async () => true,
      listModels: async () => [{ provider: id, modelName }],
      generate: generate as LlmProvider["generate"],
    };
  }

  const ok = (text: string) => async () => ({
    text,
    tokensIn: 1,
    tokensOut: 1,
    modelUsed: "m",
    isLocal: false,
    provider: "x",
  });
  const boom = (kind: "transport" | "auth" | "request", status: number) => async () => {
    throw new LlmProviderError(`x: HTTP ${String(status)}`, kind, status);
  };

  function routerWith(
    remoteGen: () => Promise<never> | Promise<{ text: string }>,
    localGen: () => Promise<never> | Promise<{ text: string }>,
    cfg: LlmRouterConfig = CFG,
  ) {
    const r = new LlmRouter(cfg);
    r.registerRoute(provider("remote", "remote-model", remoteGen), "remote-model");
    r.registerRoute(provider("ollama", "local-model", localGen), "local-model");
    return r;
  }

  test("a TRANSPORT failure falls through to the next route and succeeds", async () => {
    let localCalls = 0;
    const r = routerWith(boom("transport", 503), async () => {
      localCalls += 1;
      return (await ok("local answer")()) as never;
    });
    expect((await r.generate({ task: "reasoning", prompt: "hi" })).text).toBe("local answer");
    expect(localCalls).toBe(1);
  });

  test("an AUTH failure does NOT fall through -- it fails at the first route", async () => {
    // A bad key fails identically at the next vendor, so retrying only sends the same prompt to a
    // second destination: one more real outbound request and one more ledger row, no better
    // answer.
    let localCalls = 0;
    const r = routerWith(boom("auth", 401), async () => {
      localCalls += 1;
      return (await ok("local answer")()) as never;
    });
    await expect(r.generate({ task: "reasoning", prompt: "hi" })).rejects.toBeInstanceOf(
      LlmProviderError,
    );
    expect(localCalls).toBe(0);
  });

  test("a REQUEST failure does NOT fall through either", async () => {
    let localCalls = 0;
    const r = routerWith(boom("request", 400), async () => {
      localCalls += 1;
      return (await ok("local answer")()) as never;
    });
    await expect(r.generate({ task: "reasoning", prompt: "hi" })).rejects.toThrow();
    expect(localCalls).toBe(0);
  });

  test("an UNCLASSIFIED error does not fall through", async () => {
    // A plain Error carries no `kind`. Fail-closed on the RETRY decision: only an explicitly
    // transport-classified failure earns a second destination.
    let localCalls = 0;
    const r = routerWith(
      async () => {
        throw new Error("something else");
      },
      async () => {
        localCalls += 1;
        return (await ok("local answer")()) as never;
      },
    );
    await expect(r.generate({ task: "reasoning", prompt: "hi" })).rejects.toThrow("something else");
    expect(localCalls).toBe(0);
  });

  test("when EVERY route fails on transport, the LAST error is thrown", async () => {
    const r = routerWith(boom("transport", 503), async () => {
      throw new LlmProviderError("second", "transport", 500);
    });
    await expect(r.generate({ task: "reasoning", prompt: "hi" })).rejects.toThrow("second");
  });

  test("under air-gap the walk never reaches a non-local route", async () => {
    let remoteCalls = 0;
    const r = routerWith(
      async () => {
        remoteCalls += 1;
        return (await ok("cloud")()) as never;
      },
      ok("local") as () => Promise<{ text: string }>,
      { ...CFG, enforceAirGap: true },
    );
    expect((await r.generate({ task: "reasoning", prompt: "hi" })).text).toBe("local");
    expect(remoteCalls).toBe(0);
  });
});

describe("generate-time walk — no destination is invoked twice", () => {
  test("an overflow redirect does not let the walk revisit the same route", async () => {
    // `fitPromptOrFallback` can redirect an overflowing prompt onto a DIFFERENT route, and that
    // route is still ahead in the walk. Without a guard the same destination is called twice for
    // one prompt -- two real outbound requests and two ledger rows, the second buying nothing.
    let remoteCalls = 0;
    const cfg: LlmRouterConfig = {
      preferLocal: true,
      localModel: "local-model",
      minReasoningParams: 0,
      enforceAirGap: false,
      routePriority: ["ollama/local-model", "remote/remote-model"],
    };
    const mk = (id: "ollama" | "remote", model: string, onGen: () => void): LlmProvider => ({
      providerId: id,
      isLocal: id !== "remote",
      isAvailable: async () => true,
      listModels: async () => [{ provider: id, modelName: model }],
      generate: async () => {
        onGen();
        throw new LlmProviderError("down", "transport", 503);
      },
    });

    const r = new LlmRouter(cfg);
    // A tiny context window on the local route forces the overflow redirect onto the remote one.
    r.registerRoute(
      mk("ollama", "local-model", () => undefined),
      "local-model",
      {
        contextWindow: 10,
      },
    );
    r.registerRoute(
      mk("remote", "remote-model", () => {
        remoteCalls += 1;
      }),
      "remote-model",
      { contextWindow: 100000 },
    );

    await r.generate({ task: "reasoning", prompt: "x".repeat(5000) }).catch(() => undefined);
    expect(remoteCalls).toBe(1);
  });
});
