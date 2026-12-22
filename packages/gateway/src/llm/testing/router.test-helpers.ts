import type { LlmRouterConfig } from "../router.ts";
import type { LlmProvider } from "../types.ts";

// A stand-in remote model name. Was `LlmRouterConfig.remoteModel`, removed on 2026-08-28
// along with `[llm] remote_model`; these tests only ever needed an arbitrary non-local id.
export const REMOTE_MODEL = "claude-sonnet-4-6";

export function makeFakeProvider(
  id: "ollama" | "llamacpp" | "remote" | "anthropic",
  available: boolean,
): LlmProvider {
  return {
    providerId: id,
    // "anthropic" stands in for a real cloud vendor id in the task-pin air-gap test below,
    // where the point is that a non-local route stays excluded under enforce_air_gap however
    // it got to the front of the ordering — it must derive to non-local exactly like "remote".
    isLocal: id !== "remote" && id !== "anthropic",
    isAvailable: async () => available,
    // Matches the model callers register this fake under below (localModel for a
    // local id, remoteModel for "remote"), so the model-aware availability probe
    // wired in Task 5 does not fail these route-selection-focused fakes on a model
    // mismatch they were never testing for. The task-pin tests below register two
    // routes on ONE provider id under short literal names ("big"/"small"/"up") so the
    // routes are trivially distinguishable at the routeId level (`ollama/big` vs
    // `ollama/small`) — this fake has no way to know at construction time which model
    // name a given `registerRoute` call will use, so those literals are listed
    // unconditionally alongside the id-derived default rather than threaded through as
    // a parameter (`makeFakeProvider` deliberately stays two-arg; see makeCaptureProvider
    // below for the helper that DOES take an explicit models list).
    listModels: async () => [
      {
        provider: id,
        modelName: id === "remote" ? REMOTE_MODEL : DEFAULT_CONFIG.localModel,
      },
      { provider: id, modelName: "big" },
      { provider: id, modelName: "small" },
      { provider: id, modelName: "up" },
    ],
    generate: async (_opts) => ({
      text: `response from ${id}`,
      tokensIn: 1,
      tokensOut: 1,
      modelUsed: id,
      isLocal: id !== "remote",
      provider: id,
    }),
  };
}

export const DEFAULT_CONFIG: LlmRouterConfig = {
  preferLocal: true,
  localModel: "llama3.2",
  minReasoningParams: 7,
  enforceAirGap: false,
};

export function makeFakeRouteProvider(
  id: string,
  isLocal: boolean,
  available: boolean,
  // The models this fake's daemon reports — must include whatever model name the
  // caller then registers this provider under, or the model-aware availability
  // probe (Task 5) reports `model_absent` regardless of `available`.
  models: string[] = [],
): LlmProvider {
  return {
    providerId: id,
    isLocal,
    isAvailable: async () => available,
    listModels: async () => models.map((m) => ({ provider: id, modelName: m })),
    generate: async () => ({
      text: `response from ${id}`,
      tokensIn: 1,
      tokensOut: 1,
      modelUsed: id,
      isLocal,
      provider: id,
    }),
  };
}
