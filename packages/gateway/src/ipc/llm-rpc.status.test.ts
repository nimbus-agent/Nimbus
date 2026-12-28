import { describe, expect, mock, test } from "bun:test";
import type { LlmRegistry } from "../llm/registry.ts";
import { RouteAvailabilityProbe } from "../llm/route-availability.ts";
import type { ModelRoute } from "../llm/types.ts";
import { dispatchLlmRpc, type LlmRouteStatus } from "./llm-rpc.ts";

describe("llm.getRouterStatus", () => {
  test("returns a routing decision per task type", async () => {
    const getRouterStatus = mock(async () => ({
      classification: { providerId: "ollama", modelName: "gemma:2b", reason: "default" },
      reasoning: { providerId: "remote", modelName: "claude", reason: "air-gap off" },
      summarisation: { providerId: "ollama", modelName: "llama3.2", reason: "default" },
      agent_step: { providerId: "ollama", modelName: "llama3.2", reason: "default" },
    }));
    const registry = { getRouterStatus } as unknown as LlmRegistry;
    const r = await dispatchLlmRpc("llm.getRouterStatus", null, { registry, notify: () => {} });
    expect(r.kind).toBe("hit");
    const val = (r as { kind: "hit"; value: { decisions: Record<string, unknown> } }).value;
    expect(Object.keys(val.decisions).sort((a, b) => a.localeCompare(b))).toEqual([
      "agent_step",
      "classification",
      "reasoning",
      "summarisation",
    ]);
  });
});

// A minimal `LlmProvider`-shaped fake — enough for `RouteAvailabilityProbe.check()` to exercise
// its real reachable/model-listing logic against, rather than mocking the probe's own verdict.
/**
 * A fake registry that mirrors the real one's OWNERSHIP of the availability probe: one
 * `RouteAvailabilityProbe` per registry, reached only through `checkRoute`. `llm.status` used to
 * construct a probe of its own per request — a cache no other caller shared, so it could report a
 * route available that the router had already routed past. The fake still exercises the probe's
 * REAL reachable/model-listing logic; only its owner changed.
 */
function makeFakeRouteRegistry(
  routes: unknown[],
  unrequested: readonly string[] = [],
): LlmRegistry {
  const probe = new RouteAvailabilityProbe();
  return {
    llmRouter: { routes: () => routes },
    checkRoute: (route: ModelRoute) => probe.check(route),
    isUnrequested: (id: string) => unrequested.includes(id),
  } as unknown as LlmRegistry;
}

function makeFakeLlmProvider(opts: {
  providerId: string;
  isLocal: boolean;
  reachable: boolean;
  reportedModels: string[];
}) {
  return {
    providerId: opts.providerId,
    isLocal: opts.isLocal,
    isAvailable: async () => opts.reachable,
    listModels: async () =>
      opts.reportedModels.map((modelName) => ({ provider: opts.providerId, modelName })),
    generate: async () => {
      throw new Error("generate() not used by this test");
    },
  };
}

describe("llm.status", () => {
  test("lists every route (routeId, providerId, modelName, isLocal, available, reason, contextWindow)", async () => {
    const provider = makeFakeLlmProvider({
      providerId: "ollama",
      isLocal: true,
      reachable: true,
      reportedModels: ["qwen3:8b"],
    });
    // Two routes sharing one provider instance/daemon: this is the headline case (deferred
    // finding, Task 3/10) — a same-provider, different-model fallback must be expressible.
    // Listing every route separately (rather than the old one-decision-per-task-type shape)
    // makes "ollama/qwen3:8b is up, ollama/gemma3:12b is down" visible without any fallback
    // field at all.
    const routes = [
      {
        routeId: "ollama/qwen3:8b",
        provider,
        modelName: "qwen3:8b",
        meta: { contextWindow: 8192 },
      },
      {
        routeId: "ollama/gemma3:12b",
        provider,
        modelName: "gemma3:12b",
        meta: {},
      },
    ];
    const registry = makeFakeRouteRegistry(routes);
    const r = await dispatchLlmRpc("llm.status", null, { registry, notify: () => {} });
    expect(r.kind).toBe("hit");
    const val = (r as { kind: "hit"; value: { routes: LlmRouteStatus[] } }).value;
    expect(val.routes).toHaveLength(2);

    const qwen = val.routes.find((x) => x.routeId === "ollama/qwen3:8b");
    expect(qwen).toMatchObject({
      routeId: "ollama/qwen3:8b",
      providerId: "ollama",
      modelName: "qwen3:8b",
      isLocal: true,
      available: true,
      reason: "ok",
      contextWindow: 8192,
    });

    // The absent-model route: same provider/daemon (so provider_unreachable cannot explain
    // it), but its own modelName was never pulled — must report `model_absent`, distinct from
    // `provider_unreachable`, and its contextWindow must stay undefined (never fabricated).
    const gemma = val.routes.find((x) => x.routeId === "ollama/gemma3:12b");
    expect(gemma).toMatchObject({
      routeId: "ollama/gemma3:12b",
      providerId: "ollama",
      modelName: "gemma3:12b",
      isLocal: true,
      available: false,
      reason: "model_absent",
    });
    expect(gemma?.contextWindow).toBeUndefined();
  });

  test("reports provider_unreachable (not model_absent) when the daemon itself is down", async () => {
    const provider = makeFakeLlmProvider({
      providerId: "llamacpp",
      isLocal: true,
      reachable: false,
      reportedModels: [],
    });
    const routes = [
      { routeId: "llamacpp/model.gguf", provider, modelName: "model.gguf", meta: {} },
    ];
    const registry = makeFakeRouteRegistry(routes);
    const r = await dispatchLlmRpc("llm.status", null, { registry, notify: () => {} });
    const val = (r as { kind: "hit"; value: { routes: LlmRouteStatus[] } }).value;
    expect(val.routes[0]).toMatchObject({ available: false, reason: "provider_unreachable" });
  });

  test("a route nobody asked for is listed only while its server answers", async () => {
    for (const reachable of [true, false]) {
      const provider = makeFakeLlmProvider({
        providerId: "llamacpp",
        isLocal: true,
        reachable,
        reportedModels: ["m"],
      });
      const routes = [{ routeId: "llamacpp/m", provider, modelName: "m", meta: {} }];
      const registry = makeFakeRouteRegistry(routes, ["llamacpp/m"]);
      const r = await dispatchLlmRpc("llm.status", null, { registry, notify: () => {} });
      const val = (r as { kind: "hit"; value: { routes: LlmRouteStatus[] } }).value;
      expect(val.routes.map((x) => x.routeId)).toEqual(reachable ? ["llamacpp/m"] : []);
    }
  });

  test("returns an empty route list when no routes are registered", async () => {
    const registry = makeFakeRouteRegistry([]);
    const r = await dispatchLlmRpc("llm.status", null, { registry, notify: () => {} });
    expect(r.kind).toBe("hit");
    expect((r as { kind: "hit"; value: { routes: LlmRouteStatus[] } }).value.routes).toEqual([]);
  });

  // `packages/cli` cannot import gateway types — the dependency rule is IPC-only, no source
  // imports (see CLAUDE.md "Dependency rules") — so `packages/cli/src/commands/llm.ts`'s
  // `RouteStatus` is a HAND-MAINTAINED copy of this shape, and its own tests mock the IPC
  // client wholesale rather than talking to a real dispatcher. Nothing on the CLI side would
  // notice a gateway-side reshape. This already happened once in this branch — a caller went
  // on reading `res.decisions.classification` after `llm.status` became a route list, and the
  // whole suite stayed green (see Task 10). Pinning the EXACT key set here (not `toMatchObject`,
  // which tolerates extra fields) is the gateway half of the fix; the CLI half stays a
  // documented bound — see docs/CHANGELOG.md's 2026-08-27 entry.
  test("pins the exact route object key set (available route: contextWindow present)", async () => {
    const provider = makeFakeLlmProvider({
      providerId: "ollama",
      isLocal: true,
      reachable: true,
      reportedModels: ["qwen3:8b"],
    });
    const routes = [
      {
        routeId: "ollama/qwen3:8b",
        provider,
        modelName: "qwen3:8b",
        meta: { contextWindow: 8192 },
      },
    ];
    const registry = makeFakeRouteRegistry(routes);
    const r = await dispatchLlmRpc("llm.status", null, { registry, notify: () => {} });
    expect(r.kind).toBe("hit");
    const value = (r as { kind: "hit"; value: { routes: LlmRouteStatus[] } }).value;
    // Top level: exactly `{ routes }` — no sibling key the CLI's `LlmStatusResponse` doesn't
    // also declare.
    expect(Object.keys(value).sort()).toEqual(["routes"]);
    const route = value.routes[0];
    expect(route).toBeDefined();
    expect(Object.keys(route as object).sort()).toEqual([
      "available",
      "contextWindow",
      "isLocal",
      "modelName",
      "providerId",
      "reason",
      "routeId",
    ]);
  });

  test("pins the exact route object key set (contextWindow ABSENT — never a fabricated key)", async () => {
    const provider = makeFakeLlmProvider({
      providerId: "ollama",
      isLocal: true,
      reachable: true,
      reportedModels: ["qwen3:8b"],
    });
    // No `meta.contextWindow` at all — the route object must OMIT the key entirely (matching
    // the CLI's "render — for a missing contextWindow" contract), not carry it as `undefined`.
    const routes = [{ routeId: "ollama/qwen3:8b", provider, modelName: "qwen3:8b", meta: {} }];
    const registry = makeFakeRouteRegistry(routes);
    const r = await dispatchLlmRpc("llm.status", null, { registry, notify: () => {} });
    const value = (r as { kind: "hit"; value: { routes: LlmRouteStatus[] } }).value;
    const route = value.routes[0];
    expect(route).toBeDefined();
    expect(Object.keys(route as object).sort()).toEqual([
      "available",
      "isLocal",
      "modelName",
      "providerId",
      "reason",
      "routeId",
    ]);
    expect("contextWindow" in (route as object)).toBe(false);
  });
});

describe("llm.status reads the registry-owned probe (Fix E)", () => {
  test("availability comes from registry.checkRoute, not a probe llm.status builds", async () => {
    // The provider itself is UNREACHABLE. A probe constructed inside `getRouteStatuses` would
    // answer `provider_unreachable` from its own private cache; the registry-owned probe is
    // the authority route selection also consults, and here it says `ok`. Only the delegating
    // implementation can produce this result — which is the whole point: the two snapshots
    // must not be able to disagree.
    const provider = makeFakeLlmProvider({
      providerId: "ollama",
      isLocal: true,
      reachable: false,
      reportedModels: [],
    });
    const routes = [{ routeId: "ollama/qwen3:8b", provider, modelName: "qwen3:8b", meta: {} }];
    const checkRoute = mock(async () => ({ available: true, reason: "ok" as const }));
    const registry = {
      llmRouter: { routes: () => routes },
      checkRoute,
    } as unknown as LlmRegistry;
    const r = await dispatchLlmRpc("llm.status", null, { registry, notify: () => {} });
    const val = (r as { kind: "hit"; value: { routes: LlmRouteStatus[] } }).value;
    expect(checkRoute).toHaveBeenCalledTimes(1);
    expect(val.routes[0]).toMatchObject({ available: true, reason: "ok" });
  });
});
