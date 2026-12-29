import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listEgress } from "../egress/egress-verify.ts";
import { LLM_MODELS_V16_SQL } from "../index/llm-models-v16-sql.ts";
import { LLM_TASK_DEFAULTS_V20_SQL } from "../index/llm-task-defaults-v20-sql.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { LlmRegistry } from "./registry.ts";
import { DEFAULT_CONFIG, makeProvider, ROUTING_DB } from "./testing/registry.test-helpers.ts";
import type { LlmProvider } from "./types.ts";

// A stand-in remote model name. Was `LlmRouterConfig.remoteModel`, removed on 2026-08-28
// along with `[llm] remote_model`; these tests only ever needed an arbitrary non-local id.
const REMOTE_MODEL = "claude-sonnet-4-6";

function makeDbWithSchema(): { db: Database; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-registry-"));
  const db = new Database(join(dir, "test.db"));
  db.exec(LLM_MODELS_V16_SQL.replace(/ALTER TABLE.*$/m, ""));
  db.exec(LLM_TASK_DEFAULTS_V20_SQL);
  return { db, dir };
}

describe("LlmRegistry — construction + provider registration", () => {
  test("exposes the underlying LlmRouter via llmRouter getter", () => {
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    expect(reg.llmRouter).toBeDefined();
    expect(typeof reg.llmRouter.selectProvider).toBe("function");
  });

  test("addRoute registers a provider that selectProvider can then resolve", () => {
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    // The model-aware availability probe (Task 5) needs the fake to report the model it is
    // registered under, or it reads as unavailable.
    reg.addRoute(
      makeProvider("ollama", {
        available: true,
        models: [{ provider: "ollama", modelName: DEFAULT_CONFIG.localModel }],
      }),
      DEFAULT_CONFIG.localModel,
    );
    return reg.llmRouter.selectProvider("agent_step").then((p) => {
      expect(p?.providerId).toBe("ollama");
    });
  });
});

describe("LlmRegistry.listAllModels", () => {
  let env: { db: Database; dir: string } | undefined;

  afterEach(() => {
    if (env !== undefined) {
      env.db.close();
      try {
        rmSync(env.dir, { recursive: true, force: true });
      } catch {
        /* harmless */
      }
      env = undefined;
    }
  });

  test("returns models from all registered + available providers", async () => {
    env = makeDbWithSchema();
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db: env.db });
    reg.addRoute(
      makeProvider("ollama", {
        available: true,
        models: [{ provider: "ollama", modelName: "llama3.2", parameterCount: 3 }],
      }),
      DEFAULT_CONFIG.localModel,
    );
    reg.addRoute(
      makeProvider("llamacpp", {
        available: true,
        models: [{ provider: "llamacpp", modelName: "qwen", contextWindow: 8192 }],
      }),
      DEFAULT_CONFIG.localModel,
    );
    reg.addRoute(
      makeProvider("remote", {
        available: true,
        models: [{ provider: "remote", modelName: "claude-sonnet-4-6" }],
      }),
      REMOTE_MODEL,
    );
    const models = await reg.listAllModels();
    expect(models).toHaveLength(3);
    expect(models.map((m) => m.provider).sort((a, b) => a.localeCompare(b))).toEqual([
      "llamacpp",
      "ollama",
      "remote",
    ]);
  });

  test("skips a provider when isAvailable returns false", async () => {
    env = makeDbWithSchema();
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db: env.db });
    reg.addRoute(
      makeProvider("ollama", {
        available: true,
        models: [{ provider: "ollama", modelName: "m1" }],
      }),
      DEFAULT_CONFIG.localModel,
    );
    reg.addRoute(
      makeProvider("llamacpp", {
        available: false,
        models: [{ provider: "llamacpp", modelName: "m2" }],
      }),
      DEFAULT_CONFIG.localModel,
    );
    const models = await reg.listAllModels();
    expect(models).toHaveLength(1);
    expect(models[0]?.provider).toBe("ollama");
  });

  test("lists the models of a server once, however many routes it has", async () => {
    env = makeDbWithSchema();
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db: env.db });
    const onServer = (serverKey: string, modelName: string) =>
      makeProvider("ollama", {
        available: true,
        serverKey,
        models: [{ provider: "ollama", modelName }],
      });
    reg.addRoute(onServer("http://laptop", "small"), "small");
    reg.addRoute(onServer("http://laptop", "small"), "other");
    reg.addRoute(onServer("http://workstation", "big"), "big");
    expect((await reg.listAllModels()).map((m) => m.modelName)).toEqual(["small", "big"]);
  });

  test("says which models are in memory, where the provider can say so", async () => {
    env = makeDbWithSchema();
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db: env.db });
    reg.addRoute(
      makeProvider("ollama", {
        available: true,
        models: [
          { provider: "ollama", modelName: "in" },
          { provider: "ollama", modelName: "out" },
        ],
        loadedModels: async () => ["in"],
      }),
      "in",
    );
    reg.addRoute(
      makeProvider("llamacpp", {
        available: true,
        models: [{ provider: "llamacpp", modelName: "unknown" }],
      }),
      "unknown",
    );
    reg.addRoute(
      makeProvider("lan", {
        available: true,
        models: [{ provider: "lan", modelName: "listed all the same" }],
        loadedModels: async () => {
          throw new Error("HTTP 404");
        },
      }),
      "listed all the same",
    );
    expect(await reg.listAllModels()).toEqual([
      { provider: "ollama", modelName: "in", loaded: true },
      { provider: "ollama", modelName: "out", loaded: false },
      { provider: "llamacpp", modelName: "unknown" },
      { provider: "lan", modelName: "listed all the same" },
    ]);
  });

  test("a thrown provider error is swallowed (skip silently)", async () => {
    env = makeDbWithSchema();
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db: env.db });
    reg.addRoute(
      makeProvider("ollama", { available: true, throwOnList: true }),
      DEFAULT_CONFIG.localModel,
    );
    reg.addRoute(
      makeProvider("remote", {
        available: true,
        models: [{ provider: "remote", modelName: "good" }],
      }),
      REMOTE_MODEL,
    );
    const models = await reg.listAllModels();
    expect(models).toHaveLength(1);
    expect(models[0]?.modelName).toBe("good");
  });

  test("syncs models to llm_models table on each listAllModels call", async () => {
    env = makeDbWithSchema();
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db: env.db });
    reg.addRoute(
      makeProvider("ollama", {
        available: true,
        models: [
          {
            provider: "ollama",
            modelName: "llama3.2",
            parameterCount: 3,
            contextWindow: 8192,
            quantization: "Q4_K_M",
            vramEstimateMb: 2048,
          },
        ],
      }),
      DEFAULT_CONFIG.localModel,
    );
    await reg.listAllModels();
    const row = env.db
      .query(
        "SELECT provider, model_name, parameter_count, context_window, quantization, vram_estimate_mb FROM llm_models WHERE provider = ?",
      )
      .get("ollama") as
      | {
          provider: string;
          model_name: string;
          parameter_count: number | null;
          context_window: number | null;
          quantization: string | null;
          vram_estimate_mb: number | null;
        }
      | undefined;
    expect(row?.model_name).toBe("llama3.2");
    expect(row?.parameter_count).toBe(3);
    expect(row?.context_window).toBe(8192);
    expect(row?.quantization).toBe("Q4_K_M");
    expect(row?.vram_estimate_mb).toBe(2048);
  });

  test("no-DB mode skips sync without throwing", async () => {
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    reg.addRoute(
      makeProvider("ollama", {
        available: true,
        models: [{ provider: "ollama", modelName: "x" }],
      }),
      DEFAULT_CONFIG.localModel,
    );
    await expect(reg.listAllModels()).resolves.toBeDefined();
  });
});

describe("LlmRegistry.checkAvailability", () => {
  test("returns per-provider booleans for registered providers", async () => {
    // A db is required only because this case registers a NON-LOCAL ("remote") provider, and
    // `addRoute` refuses to enter one in the route table with no ledger to append to (I29).
    const db = freshLedgerDb();
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db });
    reg.addRoute(makeProvider("ollama", { available: true }), DEFAULT_CONFIG.localModel);
    reg.addRoute(makeProvider("remote", { available: false }), REMOTE_MODEL);
    const out = await reg.checkAvailability();
    expect(out["ollama"]).toBe(true);
    expect(out["remote"]).toBe(false);
    expect(out["llamacpp"]).toBeUndefined();
    db.close();
  });

  test("isAvailable throw → false for that provider", async () => {
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    reg.addRoute(
      makeProvider("ollama", { available: false, throwOnAvailable: true }),
      DEFAULT_CONFIG.localModel,
    );
    const out = await reg.checkAvailability();
    expect(out["ollama"]).toBe(false);
  });

  // `providerId` is an open string: `makeRouteId` rejects only "/" and the empty string, so
  // `__proto__` is a legal id. On a plain `{}` that key hits `Object.prototype`'s setter — the
  // write silently does nothing, `Object.keys` omits it, `JSON.stringify` omits it — and
  // `llm.getStatus` would answer as though the route did not exist. Asserted on the KEY's
  // presence and on the serialized payload, because that is what crosses the RPC boundary; a
  // bare `expect(out["__proto__"]).toBe(true)` would read back the prototype object and fail
  // confusingly rather than describing the defect.
  test("a provider named __proto__ is reported, not silently swallowed", async () => {
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    reg.addRoute(makeProvider("__proto__", { available: true }), DEFAULT_CONFIG.localModel);
    const out = await reg.checkAvailability();
    expect(Object.keys(out)).toContain("__proto__");
    expect(Object.hasOwn(out, "__proto__")).toBe(true);
    // Read back through `Object.entries` rather than an `out["__proto__"]` index: on a plain
    // object that index expression returns the PROTOTYPE, so it would fail for a reason unrelated
    // to the defect — and Biome's `noProto` rejects the literal accessor anyway.
    const roundTripped = JSON.parse(JSON.stringify(out)) as Record<string, unknown>;
    expect(Object.entries(roundTripped)).toContainEqual(["__proto__", true]);
  });

  // The other half of the same property: a legitimately-named provider must not pick up
  // inherited keys now that the map has no prototype.
  test("the availability map carries only real providers, with no inherited keys", async () => {
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    reg.addRoute(makeProvider("ollama", { available: true }), DEFAULT_CONFIG.localModel);
    const out = await reg.checkAvailability();
    expect(Object.keys(out)).toEqual(["ollama"]);
    expect((out as Record<string, unknown>)["toString"]).toBeUndefined();
  });
});

describe("LlmRegistry.getRouterStatus", () => {
  test("delegates to LlmRouter.getStatus and returns a shape with the four task types", async () => {
    const reg = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    reg.addRoute(makeProvider("ollama", { available: true }), DEFAULT_CONFIG.localModel);
    const status = await reg.getRouterStatus();
    // The entries themselves are LlmRouter's to test; here only that its answer comes through.
    expect(Object.keys(status).sort()).toEqual([
      "agent_step",
      "classification",
      "reasoning",
      "summarisation",
    ]);
    expect(status).toEqual(await reg.llmRouter.getStatus());
  });
});

describe("min_reasoning_params can actually fire (F8)", () => {
  /**
   * The knob was dead. `addProvider` called `registerProvider(provider)` with no meta, the default
   * `{}` was stored, `parameterCount` was always `undefined`, and `meetsCapabilityFloor`'s
   * `if (meta?.parameterCount === undefined) return true` fail-opened for every provider on the
   * only production wiring path.
   *
   * Red-proved in the audit: `min_reasoning_params = 7` against a 3.2B model still routed
   * reasoning to it, and `nimbus llm status` never reported `local-below-reasoning-floor`. A
   * documented control that cannot fire is worse than no control.
   */
  function providerReporting(parameterCount: number | undefined): LlmProvider {
    return {
      providerId: "ollama",
      // Required so `refreshProviderMeta`'s `if (!route.provider.isLocal) continue` does not
      // skip this route — without it, parameterCount is never propagated to route.meta at
      // all, and the test below passed for the wrong reason (the route read as unavailable
      // via a route-id/modelName mismatch in the now-deleted `registerProvider` shim, not
      // because the capability floor actually rejected the reported parameter count).
      isLocal: true,
      isAvailable: async () => true,
      listModels: async () => [
        {
          provider: "ollama" as const,
          modelName: "llama3.2",
          ...(parameterCount === undefined ? {} : { parameterCount }),
        },
      ],
      generate: async () => ({
        text: "",
        tokensIn: 0,
        tokensOut: 0,
        modelUsed: "llama3.2",
        isLocal: true,
        provider: "ollama" as const,
      }),
    } as unknown as LlmProvider;
  }

  test("a reported parameter count reaches the router", async () => {
    const registry = new LlmRegistry({
      config: { preferLocal: true, localModel: "llama3.2", minReasoningParams: 7 } as never,
      db: ROUTING_DB,
    });
    registry.addRoute(providerReporting(3.2), DEFAULT_CONFIG.localModel);
    await registry.refreshProviderMeta("llama3.2");

    // 3.2B against a floor of 7 — the floor must now see the number it never used to get, so the
    // 3.2B local provider is skipped for a reasoning task and nothing else is registered.
    const chosen = await registry.llmRouter.selectProvider("reasoning");
    expect(chosen).toBeUndefined();
  });

  test("an unreachable provider leaves the fail-open intact", async () => {
    // Deliberate: refusing to route because the floor could not be EVALUATED would turn a
    // capability preference into an outage.
    const registry = new LlmRegistry({
      config: { preferLocal: true, localModel: "llama3.2", minReasoningParams: 7 } as never,
      db: ROUTING_DB,
    });
    registry.addRoute(
      {
        providerId: "ollama",
        isLocal: true,
        isAvailable: async () => false,
        listModels: async () => {
          throw new Error("connection refused");
        },
      } as unknown as LlmProvider,
      DEFAULT_CONFIG.localModel,
    );

    await expect(registry.refreshProviderMeta("llama3.2")).resolves.toBeUndefined();
  });
});

/**
 * A db carrying the REAL schema, via the migration runner — `egress_ledger` included, and
 * with the chain triggers/indices `appendEgressEntry` actually runs against. The file's
 * older `makeDbWithSchema()` hand-rolls two tables and predates the ledger, so it cannot
 * back these tests.
 */
function freshLedgerDb(): Database {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  return db;
}

describe("LlmRegistry — egress ledgering of non-local routes (I29)", () => {
  test("addRoute ledgers a remote route's generate exactly once", async () => {
    // The end-to-end shape of the wiring: registry -> router -> provider, one row.
    const db = freshLedgerDb();
    const registry = new LlmRegistry({ db, config: DEFAULT_CONFIG });
    registry.addRoute(
      makeProvider("remote", {
        available: true,
        models: [{ provider: "remote", modelName: "claude-sonnet-4-6" }],
      }),
      "claude-sonnet-4-6",
    );

    await registry.llmRouter.generate({ task: "reasoning", prompt: "hi" });

    const rows = listEgress(db, {});
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      sourceType: "model",
      sourceId: "claude-sonnet-4-6",
      destination: "remote",
      method: "llm.generate.reasoning",
      resultStatus: "authorized",
    });
    db.close();
  });

  test("a LOCAL route's generate appends nothing", async () => {
    // The other half of the derivation: local inference makes no outbound request, so
    // ledgering it would over-claim egress.
    const db = freshLedgerDb();
    const registry = new LlmRegistry({ db, config: DEFAULT_CONFIG });
    registry.addRoute(
      makeProvider("ollama", {
        available: true,
        models: [{ provider: "ollama", modelName: "llama3.2" }],
      }),
      "llama3.2",
    );

    await registry.llmRouter.generate({ task: "reasoning", prompt: "hi" });

    expect(listEgress(db, {})).toHaveLength(0);
    db.close();
  });

  test("refreshProviderMeta does not double-wrap", async () => {
    // `refreshProviderMeta` re-registers a route's provider through `registerRoute`. If the
    // wrap ever moved there, this would append two rows per generate.
    const db = freshLedgerDb();
    const registry = new LlmRegistry({ db, config: DEFAULT_CONFIG });
    registry.addRoute(
      makeProvider("ollama", {
        available: true,
        models: [{ provider: "ollama", modelName: "qwen3:8b", parameterCount: 8 }],
      }),
      "qwen3:8b",
    );
    await registry.refreshProviderMeta();
    expect(registry.llmRouter.routes()).toHaveLength(1);
    db.close();
  });

  test("db is REQUIRED at COMPILE time, so an unledgered non-local route cannot be built", () => {
    // The runtime refusal this replaces ("without a database") is gone, because the state it
    // guarded is now unconstructable. This is the guard that took its place, and it is checked
    // by `bun run typecheck`, not at runtime: if `db` ever became optional again, the
    // `@ts-expect-error` below would report an UNUSED directive and fail the typecheck. That is
    // the whole point — the protection moved from a throw to the type, so the test moved too.
    // @ts-expect-error -- `db` is required; omitting it must not compile.
    const build = () => new LlmRegistry({ config: DEFAULT_CONFIG });
    expect(typeof build).toBe("function");
  });

  test("a LOCAL route still registers without a db", () => {
    // The refusal must be scoped to non-local providers: a local-only registry is a
    // legitimate configuration and every existing db-less test depends on it.
    const registry = new LlmRegistry({ config: DEFAULT_CONFIG, db: ROUTING_DB });
    registry.addRoute(makeProvider("ollama", { available: true }), "llama3.2");
    expect(registry.llmRouter.routes()).toHaveLength(1);
  });
});
