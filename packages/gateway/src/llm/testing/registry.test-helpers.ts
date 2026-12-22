import { Database } from "bun:sqlite";
import type { LlmRouterConfig } from "../router.ts";
import type { LlmModelInfo, LlmProvider, PullProgressChunk } from "../types.ts";

export const DEFAULT_CONFIG: LlmRouterConfig = {
  preferLocal: true,
  localModel: "llama3.2",
  minReasoningParams: 7,
  enforceAirGap: false,
};

type ProviderOpts = {
  available: boolean;
  models?: LlmModelInfo[];
  loadModel?: (m: string) => Promise<void>;
  unloadModel?: (m: string) => Promise<void>;
  pullModel?: (
    m: string,
    opts: { signal?: AbortSignal; onProgress?: (p: PullProgressChunk) => void },
  ) => Promise<void>;
  throwOnAvailable?: boolean;
  throwOnList?: boolean;
};

export function makeProvider(id: string, opts: ProviderOpts): LlmProvider {
  const base = {
    providerId: id,
    isLocal: id !== "remote",
    isAvailable: async () => {
      if (opts.throwOnAvailable === true) throw new Error("availability check failed");
      return opts.available;
    },
    listModels: async (): Promise<LlmModelInfo[]> => {
      if (opts.throwOnList === true) throw new Error("listModels failed");
      return opts.models ?? [];
    },
    generate: async () => ({
      text: "x",
      tokensIn: 1,
      tokensOut: 1,
      modelUsed: id,
      isLocal: id !== "remote",
      provider: id,
    }),
  };

  if (opts.loadModel !== undefined) {
    (base as unknown as { loadModel: (m: string) => Promise<void> }).loadModel = opts.loadModel;
  }
  if (opts.unloadModel !== undefined) {
    (base as unknown as { unloadModel: (m: string) => Promise<void> }).unloadModel =
      opts.unloadModel;
  }
  if (opts.pullModel !== undefined) {
    (base as unknown as { pullModel: typeof opts.pullModel }).pullModel = opts.pullModel;
  }
  return base;
}

/**
 * A database for the ROUTING-only tests.
 *
 * `LlmRegistryOptions.db` became required (#1356) so an unledgered non-local route is a compile
 * error rather than a runtime refusal. These tests register LOCAL providers only, and
 * `wrapLedgeredProvider` returns a local provider UNCHANGED without touching the handle — so a
 * bare in-memory database with no schema is sufficient, and they stay as cheap as they were when
 * they passed nothing. A test that registers a non-local provider needs `makeDbWithSchema()`
 * below instead, because the wrapper will really append to `egress_ledger`.
 */
export const ROUTING_DB = new Database(":memory:");
