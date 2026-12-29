import { afterEach, describe, expect, jest, mock, test } from "bun:test";
import type { LlmRegistry } from "../llm/registry.ts";
import type { LlmModelInfo } from "../llm/types.ts";
import type { LlmRpcContext } from "./llm-rpc.ts";
import { dispatchLlmRpc, LlmRpcError } from "./llm-rpc.ts";

function makeFakeRegistry(models: LlmModelInfo[] = []): LlmRpcContext["registry"] {
  return {
    listAllModels: async () => models,
    checkAvailability: async () => ({ ollama: true, llamacpp: false }),
  } as unknown as LlmRpcContext["registry"];
}

describe("dispatchLlmRpc", () => {
  test("returns miss for unknown method", async () => {
    const ctx: LlmRpcContext = { registry: makeFakeRegistry(), notify: () => {} };
    const result = await dispatchLlmRpc("unknown.method", {}, ctx);
    expect(result.kind).toBe("miss");
  });

  test("returns miss for non-llm prefix", async () => {
    const ctx: LlmRpcContext = { registry: makeFakeRegistry(), notify: () => {} };
    const result = await dispatchLlmRpc("connector.list", {}, ctx);
    expect(result.kind).toBe("miss");
  });

  test("llm.listModels returns model list", async () => {
    const models: LlmModelInfo[] = [
      { provider: "ollama", modelName: "llama3.2", contextWindow: 128000 },
    ];
    const ctx: LlmRpcContext = { registry: makeFakeRegistry(models), notify: () => {} };
    const result = await dispatchLlmRpc("llm.listModels", {}, ctx);
    expect(result.kind).toBe("hit");
    if (result.kind === "hit") {
      const value = result.value as { models: LlmModelInfo[] };
      expect(value.models).toHaveLength(1);
      expect(value.models[0]?.modelName ?? "").toBe("llama3.2");
    }
  });

  test("llm.getStatus returns availability map", async () => {
    const ctx: LlmRpcContext = { registry: makeFakeRegistry(), notify: () => {} };
    const result = await dispatchLlmRpc("llm.getStatus", {}, ctx);
    expect(result.kind).toBe("hit");
    if (result.kind === "hit") {
      const value = result.value as { available: Record<string, boolean> };
      expect(value.available["ollama"]).toBe(true);
      expect(value.available["llamacpp"]).toBe(false);
    }
  });
});

describe("llm.pullModel", () => {
  test("returns { pullId } and calls registry.pullModel", async () => {
    const pullModel = mock(async () => {});
    const registry = { pullModel } as unknown as LlmRegistry;
    const notify = mock((_m: string, _p: unknown) => {});
    const result = await dispatchLlmRpc(
      "llm.pullModel",
      { provider: "ollama", modelName: "gemma:2b" },
      { registry, notify },
    );
    expect(result.kind).toBe("hit");
    expect((result as { kind: "hit"; value: { pullId: string } }).value.pullId).toMatch(/^pull_/);
    expect(pullModel).toHaveBeenCalledTimes(1);
  });

  test("rejects empty provider with -32602", async () => {
    const registry = { pullModel: mock(async () => {}) } as unknown as LlmRegistry;
    await expect(
      dispatchLlmRpc(
        "llm.pullModel",
        { provider: "", modelName: "x" },
        { registry, notify: () => {} },
      ),
    ).rejects.toThrow();
  });

  // Deferred finding (Task 6/10): validity of a provider string is no longer decided by an
  // RPC-level closed set — `requireModelParams` accepts any non-empty string, so an
  // unregistered provider reaches `registry.pullModel` (the widened, open-string provider signature),
  // and its rejection surfaces the same way any other pull failure does: via `llm.pullFailed`,
  // not an RPC-level throw (pullModel returns { pullId } immediately, fire-and-forget).
  test("an unregistered provider is rejected by the registry, not by RPC-level validation", async () => {
    const registryError = new Error("Provider not registered: remote");
    const pullModel = mock(async () => {
      throw registryError;
    });
    const registry = { pullModel } as unknown as LlmRegistry;
    const notify = mock((_m: string, _p: unknown) => {});
    const result = await dispatchLlmRpc(
      "llm.pullModel",
      { provider: "remote", modelName: "x" },
      { registry, notify },
    );
    expect(result.kind).toBe("hit");
    expect(pullModel).toHaveBeenCalledWith("remote", "x", expect.anything());
    // Let the fire-and-forget .then()/.catch() chain settle.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(notify).toHaveBeenCalledWith(
      "llm.pullFailed",
      expect.objectContaining({ provider: "remote", error: "Provider not registered: remote" }),
    );
  });
});

describe("llm.cancelPull", () => {
  test("returns cancelled:false for unknown pullId", async () => {
    const r = await dispatchLlmRpc(
      "llm.cancelPull",
      { pullId: "pull_unknown_000" },
      { registry: {} as unknown as LlmRegistry, notify: () => {} },
    );
    expect(r.kind).toBe("hit");
    expect((r as { kind: "hit"; value: { cancelled: boolean } }).value.cancelled).toBe(false);
  });

  test("rejects missing pullId with -32602", async () => {
    await expect(
      dispatchLlmRpc("llm.cancelPull", null, {
        registry: {} as unknown as LlmRegistry,
        notify: () => {},
      }),
    ).rejects.toThrow();
  });
});

describe("llm.loadModel / llm.unloadModel", () => {
  test("loadModel marks the model as loaded and returns isLoaded: true", async () => {
    const loadModel = mock(async () => {});
    const registry = { loadModel } as unknown as LlmRegistry;
    const r = await dispatchLlmRpc(
      "llm.loadModel",
      { provider: "ollama", modelName: "gemma:2b" },
      { registry, notify: () => {} },
    );
    expect(r.kind).toBe("hit");
    expect((r as { kind: "hit"; value: { isLoaded: boolean } }).value.isLoaded).toBe(true);
    // Third argument is the lifecycle discriminator: `{}` when the caller named no routeId.
    expect(loadModel).toHaveBeenCalledWith("ollama", "gemma:2b", {});
  });

  test("unloadModel returns isLoaded: false", async () => {
    const unloadModel = mock(async () => {});
    const registry = { unloadModel } as unknown as LlmRegistry;
    const r = await dispatchLlmRpc(
      "llm.unloadModel",
      { provider: "ollama", modelName: "gemma:2b" },
      { registry, notify: () => {} },
    );
    expect((r as { kind: "hit"; value: { isLoaded: boolean } }).value.isLoaded).toBe(false);
    expect(unloadModel).toHaveBeenCalledWith("ollama", "gemma:2b", {});
  });

  test("a refused load or unload is an error, and no client is told the opposite", async () => {
    const refuse = async () => {
      throw new Error("Nimbus cannot load or unload models of llamacpp");
    };
    const registry = { loadModel: refuse, unloadModel: refuse } as unknown as LlmRegistry;
    const notify = mock(() => {});
    for (const method of ["llm.loadModel", "llm.unloadModel"]) {
      await expect(
        dispatchLlmRpc(method, { provider: "llamacpp", modelName: "a.gguf" }, { registry, notify }),
      ).rejects.toThrow("cannot load or unload");
    }
    expect(notify).not.toHaveBeenCalled();
  });

  describe("a load that takes longer than a desktop call may", () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    /** Starts a load that hangs, lets 20 s pass, and gives the answer with the means to end the load. */
    async function slowLoad() {
      jest.useFakeTimers();
      const end = Promise.withResolvers<void>();
      const registry = { loadModel: () => end.promise } as unknown as LlmRegistry;
      const told: unknown[] = [];
      const answer = dispatchLlmRpc(
        "llm.loadModel",
        { provider: "ollama", modelName: "llama3.1:70b" },
        { registry, notify: (method, params) => told.push([method, params]) },
      );
      jest.advanceTimersByTime(20_000);
      return { answer: await answer, end, told };
    }

    const model = { provider: "ollama", modelName: "llama3.1:70b" };

    test("answers 'not loaded yet', and tells when it is", async () => {
      const { answer, end, told } = await slowLoad();
      expect(answer).toEqual({ kind: "hit", value: { isLoaded: false } });
      expect(told).toEqual([]);
      end.resolve();
      await end.promise;
      await Promise.resolve();
      expect(told).toEqual([["llm.modelLoaded", model]]);
    });

    test("tells the reason when it fails after the answer", async () => {
      const { answer, end, told } = await slowLoad();
      expect(answer).toEqual({ kind: "hit", value: { isLoaded: false } });
      end.reject(new Error("model requires more system memory"));
      await end.promise.catch(() => undefined);
      for (let i = 0; i < 5 && told.length === 0; i++) await Promise.resolve();
      expect(told).toEqual([
        ["llm.modelLoadFailed", { ...model, error: "model requires more system memory" }],
      ]);
    });
  });

  // Deferred finding (Task 6/10): `loadModel`/`unloadModel` take an open provider string (any non-empty string) —
  // previously `requireLocalProvider` narrowed to a closed two-member union and rejected
  // "remote" before the registry was ever called, making the widened signature unreachable
  // from IPC. Now the call reaches the registry, and the registry decides validity.
  test("loadModel rejects an unregistered provider via the registry, not RPC-level validation", async () => {
    const loadModel = mock(async () => {
      throw new Error("Provider not registered: remote");
    });
    const registry = { loadModel } as unknown as LlmRegistry;
    await expect(
      dispatchLlmRpc(
        "llm.loadModel",
        { provider: "remote", modelName: "x" },
        { registry, notify: () => {} },
      ),
    ).rejects.toThrow("Provider not registered: remote");
    expect(loadModel).toHaveBeenCalledWith("remote", "x", {});
  });

  test("loadModel rejects empty provider with -32602 before reaching the registry", async () => {
    const loadModel = mock(async () => {});
    const registry = { loadModel } as unknown as LlmRegistry;
    await expect(
      dispatchLlmRpc(
        "llm.loadModel",
        { provider: "", modelName: "x" },
        { registry, notify: () => {} },
      ),
    ).rejects.toThrow();
    expect(loadModel).not.toHaveBeenCalled();
  });
});

describe("missing params map to -32602, never a raw TypeError (Fix D)", () => {
  // JSON-RPC allows `params` to be omitted entirely. The cast this replaces left `p`
  // `undefined` and the next line read `p.modelName`, throwing a raw `TypeError` — and only
  // `LlmRpcError` is mapped to `-32602 Invalid params`, so "you forgot the arguments" surfaced
  // to the client as an internal error.
  const registry = {
    pullModel: mock(async () => {}),
    loadModel: mock(async () => {}),
    unloadModel: mock(async () => {}),
    setDefault: mock(async () => {}),
  } as unknown as LlmRegistry;

  for (const method of [
    "llm.pullModel",
    "llm.loadModel",
    "llm.unloadModel",
    "llm.setDefault",
    "llm.cancelPull",
  ]) {
    for (const [label, params] of [
      ["undefined", undefined],
      ["null", null],
      ["a string", "modelName"],
      ["an array", ["gemma:2b"]],
    ] as Array<[string, unknown]>) {
      test(`${method} with ${label} params rejects as LlmRpcError(-32602)`, async () => {
        let thrown: unknown;
        try {
          await dispatchLlmRpc(method, params, { registry, notify: () => {} });
        } catch (err) {
          thrown = err;
        }
        expect(thrown).toBeInstanceOf(LlmRpcError);
        expect((thrown as LlmRpcError).rpcCode).toBe(-32602);
        // Specifically NOT a bare TypeError — the shape that produced the wrong RPC code.
        expect(thrown).not.toBeInstanceOf(TypeError);
      });
    }
  }

  test("a well-formed request still succeeds — the guard rejects shape, not content", async () => {
    const pullModel = mock(async () => {});
    const r = await dispatchLlmRpc(
      "llm.pullModel",
      { provider: "ollama", modelName: "gemma:2b" },
      { registry: { pullModel } as unknown as LlmRegistry, notify: () => {} },
    );
    expect(r.kind).toBe("hit");
    expect(pullModel).toHaveBeenCalledTimes(1);
  });

  test("a non-string routeId is rejected rather than silently dropped", async () => {
    const pullModel = mock(async () => {});
    await expect(
      dispatchLlmRpc(
        "llm.pullModel",
        { provider: "ollama", modelName: "gemma:2b", routeId: 7 },
        { registry: { pullModel } as unknown as LlmRegistry, notify: () => {} },
      ),
    ).rejects.toThrow("routeId must be a non-empty string");
    expect(pullModel).not.toHaveBeenCalled();
  });

  test("routeId is forwarded to the registry when supplied", async () => {
    const pullModel = mock(async () => {});
    await dispatchLlmRpc(
      "llm.pullModel",
      { provider: "ollama", modelName: "gemma:2b", routeId: "ollama/qwen3:8b" },
      { registry: { pullModel } as unknown as LlmRegistry, notify: () => {} },
    );
    expect(pullModel).toHaveBeenCalledWith(
      "ollama",
      "gemma:2b",
      expect.objectContaining({ routeId: "ollama/qwen3:8b" }),
    );
  });
});
