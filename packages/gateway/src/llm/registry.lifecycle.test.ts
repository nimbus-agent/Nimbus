import { describe, expect, test } from "bun:test";
import { LlmRegistry } from "./registry.ts";
import { DEFAULT_CONFIG, makeProvider, ROUTING_DB } from "./testing/registry.test-helpers.ts";
import type { LlmModelInfo } from "./types.ts";

describe("LlmRegistry.loadModel / unloadModel", () => {
  test("loadModel invokes the provider's loadModel when defined", async () => {
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    let captured = "";
    reg.addRoute(
      makeProvider("llamacpp", {
        available: true,
        loadModel: async (m) => {
          captured = m;
        },
      }),
      DEFAULT_CONFIG.localModel,
    );
    await reg.loadModel("llamacpp", "qwen.gguf");
    expect(captured).toBe("qwen.gguf");
  });

  test("a provider that cannot load or unload refuses, and never says it did", async () => {
    // It answered "loaded" / "unloaded" and did nothing.
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    reg.addRoute(makeProvider("llamacpp", { available: true }), DEFAULT_CONFIG.localModel);
    const refusal =
      "Nimbus cannot load or unload models of llamacpp: their server decides what stays in memory.";
    await expect(reg.loadModel("llamacpp", "any-model")).rejects.toThrow(refusal);
    await expect(reg.unloadModel("llamacpp", "any-model")).rejects.toThrow(refusal);
  });

  test("loadModel throws when provider is not registered", async () => {
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    await expect(reg.loadModel("ollama", "x")).rejects.toThrow("Provider not registered: ollama");
  });

  test("unloadModel invokes the provider's unloadModel when defined", async () => {
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    let captured = "";
    reg.addRoute(
      makeProvider("llamacpp", {
        available: true,
        unloadModel: async (m) => {
          captured = m;
        },
      }),
      DEFAULT_CONFIG.localModel,
    );
    await reg.unloadModel("llamacpp", "qwen.gguf");
    expect(captured).toBe("qwen.gguf");
  });

  test("unloadModel throws for unregistered provider", async () => {
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    await expect(reg.unloadModel("llamacpp", "x")).rejects.toThrow(
      "Provider not registered: llamacpp",
    );
  });
});

describe("LlmRegistry.pullModel", () => {
  test("dispatches to provider.pullModel when supported", async () => {
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    let captured = "";
    reg.addRoute(
      makeProvider("ollama", {
        available: true,
        pullModel: async (m) => {
          captured = m;
        },
      }),
      DEFAULT_CONFIG.localModel,
    );
    await reg.pullModel("ollama", "llama3.2");
    expect(captured).toBe("llama3.2");
  });

  test("rejects with TypeError when provider lacks pullModel", async () => {
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    reg.addRoute(makeProvider("llamacpp", { available: true }), DEFAULT_CONFIG.localModel);
    await expect(reg.pullModel("llamacpp", "x")).rejects.toThrow(
      "Provider llamacpp does not support pullModel",
    );
  });

  test("rejects when provider is not registered", async () => {
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    await expect(reg.pullModel("ollama", "x")).rejects.toThrow("Provider not registered: ollama");
  });
});

// `LlmRegistry.setDefault` was removed with #1383. Its two tests asserted an UPSERT into
// `llm_task_defaults` — a table that had a writer and no reader, so they proved the write
// happened while the setting it represented did nothing. The behaviour that replaced it is
// covered where it now lives, in `ipc/llm-rpc.test.ts`: `llm.setDefault` writes `[llm.tasks]`,
// updates the live router, and refuses an unregistered route or a missing config path.
describe("LlmRegistry.addRoute + providerId-keyed lifecycle (Task 6)", () => {
  test("pullModel works for a model that has NO route", async () => {
    // The primary use of pull: fetch a model BEFORE configuring a route for it. Keying
    // lifecycle on routeId would make this impossible — see Task 6 brief.
    const pulled: string[] = [];
    const provider = makeProvider("ollama", {
      available: true,
      pullModel: async (m) => {
        pulled.push(m);
      },
    });
    const registry = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    registry.addRoute(provider, "qwen3:8b");
    await registry.pullModel("ollama", "a-model-with-no-route");
    expect(pulled).toEqual(["a-model-with-no-route"]);
  });

  test("listAllModels covers a vendor id the registry has never heard of", async () => {
    const registry = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    registry.addRoute(
      makeProvider("gemini", {
        available: true,
        models: [{ provider: "gemini", modelName: "gemini-2.5-pro" }],
      }),
      "gemini-2.5-pro",
    );
    const models = await registry.listAllModels();
    expect(models.some((m) => m.provider === "gemini")).toBe(true);
  });

  test("a successful pullModel invalidates the route-availability cache for that providerId", async () => {
    // Without invalidate(), a freshly-pulled model reports model_absent for up to the
    // positive TTL — indistinguishable from the pull having failed.
    let reportedModels: string[] = [];
    const provider = makeProvider("ollama", {
      available: true,
      models: [],
      pullModel: async (m) => {
        reportedModels = [m];
      },
    });
    (provider as unknown as { listModels: () => Promise<LlmModelInfo[]> }).listModels = async () =>
      reportedModels.map((m) => ({ provider: "ollama", modelName: m }));
    const registry = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    registry.addRoute(provider, "fresh-model");
    // Prime the negative cache: at this point the daemon does not yet report the model.
    const before = await registry.llmRouter.selectProvider("agent_step");
    expect(before).toBeUndefined();
    await registry.pullModel("ollama", "fresh-model");
    const after = await registry.llmRouter.selectProvider("agent_step");
    expect(after?.providerId).toBe("ollama");
  });

  test("a FAILED pullModel does not invalidate the cache", async () => {
    // Same technique as the success test above, but the pull rejects: prime the
    // negative cache, fail the pull, THEN flip listModels() to report the model, and
    // assert the route STILL reads as unavailable — because a failed pull must not
    // have cleared the cache, and the stale (positive-TTL) entry should still be in
    // effect. This assertion is what actually distinguishes "invalidate was correctly
    // skipped" from "invalidate ran anyway" — a bare `rejects.toThrow` on the pull
    // call cannot: it stays green whether or not invalidate() runs on failure.
    let reportedModels: string[] = [];
    const provider = makeProvider("ollama", {
      available: true,
      models: [],
      pullModel: async () => {
        throw new Error("pull failed");
      },
    });
    (provider as unknown as { listModels: () => Promise<LlmModelInfo[]> }).listModels = async () =>
      reportedModels.map((m) => ({ provider: "ollama", modelName: m }));
    const registry = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    registry.addRoute(provider, "fresh-model");
    // Prime the negative cache: at this point the daemon does not report the model.
    const before = await registry.llmRouter.selectProvider("agent_step");
    expect(before).toBeUndefined();
    await expect(registry.pullModel("ollama", "fresh-model")).rejects.toThrow("pull failed");
    // The daemon now DOES report the model (as if it landed some other way) — but the
    // cache must still be serving its stale, pre-pull answer, because invalidate()
    // must not have run on this failed pull.
    reportedModels = ["fresh-model"];
    const after = await registry.llmRouter.selectProvider("agent_step");
    expect(after).toBeUndefined();
  });

  test(
    "refreshProviderMeta does not mint a spurious route from config.localModel " +
      "(Task 3 predicted bug)",
    async () => {
      const provider = makeProvider("ollama", {
        available: true,
        models: [{ provider: "ollama", modelName: "qwen3:8b", parameterCount: 8 }],
      });
      // DEFAULT_CONFIG.localModel is "llama3.2" — distinct from the route's own model,
      // so the old registerProvider-shim re-registration would mint a second route
      // "ollama/llama3.2" alongside "ollama/qwen3:8b".
      const registry = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
      registry.addRoute(provider, "qwen3:8b");
      await registry.refreshProviderMeta("qwen3:8b");
      const routes = registry.llmRouter.routes();
      expect(routes).toHaveLength(1);
      expect(routes[0]?.modelName).toBe("qwen3:8b");
      expect(routes[0]?.meta.parameterCount).toBe(8);
    },
  );

  test(
    "refreshProviderMeta does not cross-assign parameterCount between routes sharing a " +
      "daemon (Task 9 review, finding 1)",
    async () => {
      // Two DISTINCT provider instances (as `buildLlmRegistryFromToml` constructs, one per
      // [llm.local.*] entry) both pointed at the same shared Ollama daemon — so both report
      // the daemon's FULL model list, exactly as a real shared daemon would.
      const sharedDaemonListing: LlmModelInfo[] = [
        { provider: "ollama", modelName: "qwen3:8b", parameterCount: 8 },
        { provider: "ollama", modelName: "gemma3:12b", parameterCount: 12 },
      ];
      const qwenProvider = makeProvider("ollama", {
        available: true,
        models: sharedDaemonListing,
      });
      const gemmaProvider = makeProvider("ollama", {
        available: true,
        models: sharedDaemonListing,
      });
      const registry = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
      registry.addRoute(qwenProvider, "qwen3:8b");
      registry.addRoute(gemmaProvider, "gemma3:12b");

      // Mirrors the ACTUAL pre-fix production call pattern in assemble.ts: one call per
      // distinct registered model name, looped across every route.
      await registry.refreshProviderMeta("qwen3:8b");
      await registry.refreshProviderMeta("gemma3:12b");

      const routes = registry.llmRouter.routes();
      const qwenRoute = routes.find((r) => r.modelName === "qwen3:8b");
      const gemmaRoute = routes.find((r) => r.modelName === "gemma3:12b");
      // Each route must get its OWN parameterCount — never the other route's, which is
      // exactly what a caller-supplied `modelName` search applied indiscriminately to every
      // route (rather than matched against that route's own modelName) produced: whichever
      // name was refreshed LAST won for every route on the shared daemon.
      expect(qwenRoute?.meta.parameterCount).toBe(8);
      expect(gemmaRoute?.meta.parameterCount).toBe(12);
    },
  );
});

describe("LlmRegistry lifecycle — two daemons behind one vendor id (Fix I)", () => {
  test("an unambiguous vendor id still resolves with no discriminator", async () => {
    // The constraint that shapes this whole design: pulling a model that has NO route yet
    // must keep working, so lifecycle cannot key on routeId. One instance → no ambiguity.
    const pulled: string[] = [];
    const provider = makeProvider("ollama", {
      available: true,
      pullModel: async (m) => {
        pulled.push(m);
      },
    });
    const registry = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    // Two ROUTES over one provider object. The gateway makes an object per route; that case is
    // "two routes on ONE server" below.
    registry.addRoute(provider, "qwen3:8b");
    registry.addRoute(provider, "gemma3:12b");
    await registry.pullModel("ollama", "a-model-with-no-route");
    expect(pulled).toEqual(["a-model-with-no-route"]);
  });

  test("two distinct daemons under one vendor id REFUSE to guess, and name the candidates", async () => {
    // The bug: `.find(...)` on providerId sent the pull to whichever daemon was configured
    // FIRST — a multi-gigabyte download onto the wrong machine, reported as success.
    const laptopPulls: string[] = [];
    const workstationPulls: string[] = [];
    const laptop = makeProvider("ollama", {
      available: true,
      pullModel: async (m) => {
        laptopPulls.push(m);
      },
    });
    const workstation = makeProvider("ollama", {
      available: true,
      pullModel: async (m) => {
        workstationPulls.push(m);
      },
    });
    const registry = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    registry.addRoute(laptop, "qwen3:8b");
    registry.addRoute(workstation, "gemma3:12b");

    await expect(registry.pullModel("ollama", "new-model")).rejects.toThrow(/2 distinct endpoints/);
    // Naming the candidates is the point — an error the user cannot act on is barely better
    // than the silent wrong answer it replaced.
    await expect(registry.pullModel("ollama", "new-model")).rejects.toThrow(/ollama\/qwen3:8b/);
    await expect(registry.pullModel("ollama", "new-model")).rejects.toThrow(/ollama\/gemma3:12b/);
    // And NOTHING was downloaded anywhere: refusing means refusing, not "tried the first one".
    expect(laptopPulls).toEqual([]);
    expect(workstationPulls).toEqual([]);
  });

  test("routeId names which daemon the operation reaches", async () => {
    const laptopPulls: string[] = [];
    const workstationPulls: string[] = [];
    const laptop = makeProvider("ollama", {
      available: true,
      pullModel: async (m) => {
        laptopPulls.push(m);
      },
    });
    const workstation = makeProvider("ollama", {
      available: true,
      pullModel: async (m) => {
        workstationPulls.push(m);
      },
    });
    const registry = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    registry.addRoute(laptop, "qwen3:8b");
    registry.addRoute(workstation, "gemma3:12b");

    await registry.pullModel("ollama", "new-model", { routeId: "ollama/gemma3:12b" });
    expect(workstationPulls).toEqual(["new-model"]);
    expect(laptopPulls).toEqual([]);
  });

  test("loadModel/unloadModel resolve through the same rule", async () => {
    const loaded: string[] = [];
    const unloaded: string[] = [];
    const laptop = makeProvider("ollama", { available: true, loadModel: async () => {} });
    const workstation = makeProvider("ollama", {
      available: true,
      loadModel: async (m) => {
        loaded.push(m);
      },
      unloadModel: async (m) => {
        unloaded.push(m);
      },
    });
    const registry = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    registry.addRoute(laptop, "qwen3:8b");
    registry.addRoute(workstation, "gemma3:12b");

    await expect(registry.loadModel("ollama", "x")).rejects.toThrow(/2 distinct endpoints/);
    await registry.loadModel("ollama", "x", { routeId: "ollama/gemma3:12b" });
    expect(loaded).toEqual(["x"]);
    await registry.unloadModel("ollama", "x", { routeId: "ollama/gemma3:12b" });
    expect(unloaded).toEqual(["x"]);
  });

  test("two routes on ONE server are one place to pull, load and unload, with a provider each", async () => {
    // How the gateway builds them. Counted by provider object they were "2 distinct endpoints",
    // so a default install, which has two built-in Ollama routes, refused every pull.
    const reached: string[] = [];
    const routeOn = (serverKey: string) =>
      makeProvider("ollama", {
        available: true,
        serverKey,
        pullModel: async (m) => void reached.push(`${serverKey} pull ${m}`),
        loadModel: async (m) => void reached.push(`${serverKey} load ${m}`),
        unloadModel: async (m) => void reached.push(`${serverKey} unload ${m}`),
      });
    const registry = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    registry.addRoute(routeOn("http://laptop"), "qwen3:8b");
    registry.addRoute(routeOn("http://laptop"), "gemma3:12b");
    await registry.pullModel("ollama", "x");
    await registry.loadModel("ollama", "x");
    await registry.unloadModel("ollama", "x");
    expect(reached).toEqual([
      "http://laptop pull x",
      "http://laptop load x",
      "http://laptop unload x",
    ]);

    // A second server is ambiguous again, and the routes that share one are named together.
    registry.addRoute(routeOn("http://workstation"), "llama3.1:70b");
    await expect(registry.loadModel("ollama", "x")).rejects.toThrow(
      "2 distinct endpoints — pass routeId to name which one. " +
        "Candidates: ollama/qwen3:8b + ollama/gemma3:12b; ollama/llama3.1:70b",
    );
  });

  test("an unregistered routeId is rejected rather than silently ignored", async () => {
    const provider = makeProvider("ollama", { available: true, pullModel: async () => {} });
    const registry = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    registry.addRoute(provider, "qwen3:8b");
    await expect(
      registry.pullModel("ollama", "x", { routeId: "ollama/not-registered" }),
    ).rejects.toThrow("Route not registered: ollama/not-registered");
  });

  test("a routeId belonging to a DIFFERENT provider is rejected, never used as an override", async () => {
    const registry = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    registry.addRoute(makeProvider("ollama", { available: true }), "qwen3:8b");
    registry.addRoute(makeProvider("llamacpp", { available: true }), "a.gguf");
    await expect(registry.loadModel("ollama", "x", { routeId: "llamacpp/a.gguf" })).rejects.toThrow(
      /belongs to provider "llamacpp", not "ollama"/,
    );
  });
});

describe("LlmRegistry.checkRoute — the registry owns the probe (Fix E)", () => {
  test("checkRoute answers from the SAME probe route selection consults", async () => {
    // The property `llm.status` needs: one probe, one answer. A `RouteAvailabilityProbe`
    // constructed at the IPC layer had its own cache, so status could report a route
    // available while the router had already routed past it.
    let listCalls = 0;
    let reportedModels: string[] = [];
    const provider = makeProvider("ollama", { available: true, models: [] });
    (provider as unknown as { listModels: () => Promise<LlmModelInfo[]> }).listModels =
      async () => {
        listCalls += 1;
        return reportedModels.map((m) => ({ provider: "ollama", modelName: m }));
      };
    const registry = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    registry.addRoute(provider, "fresh-model");
    const route = registry.llmRouter.routes()[0];
    expect(route).toBeDefined();

    // Prime the shared cache through the ROUTER.
    expect(await registry.llmRouter.selectProvider("agent_step")).toBeUndefined();
    const callsAfterRouting = listCalls;
    // The daemon now reports the model — but the shared cache has not expired, so a probe
    // reading the same cache must still say `model_absent`. A freshly-constructed probe
    // would re-list and answer `ok`, which is exactly the divergence this closes.
    reportedModels = ["fresh-model"];
    expect(await registry.checkRoute(route as NonNullable<typeof route>)).toEqual({
      available: false,
      reason: "model_absent",
    });
    expect(listCalls).toBe(callsAfterRouting);
  });
});
