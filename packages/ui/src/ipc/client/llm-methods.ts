/** The local models and the router. */

import type { LlmAvailabilityResult, LlmListModelsResult, RouterStatusResult } from "../types";
import type { NimbusIpcClient } from "./client-types";

export const llmMethods: Pick<
  NimbusIpcClient,
  | "llmListModels"
  | "llmGetStatus"
  | "llmGetRouterStatus"
  | "llmPullModel"
  | "llmCancelPull"
  | "llmLoadModel"
  | "llmUnloadModel"
  | "llmSetDefault"
> &
  ThisType<NimbusIpcClient> = {
  async llmListModels(): Promise<LlmListModelsResult> {
    const res = await this.call<unknown>("llm.listModels", {});
    if (typeof res !== "object" || res === null) throw new Error("llm.listModels: expected object");
    return res as LlmListModelsResult;
  },
  async llmGetStatus(): Promise<LlmAvailabilityResult> {
    const res = await this.call<unknown>("llm.getStatus", {});
    if (typeof res !== "object" || res === null) throw new Error("llm.getStatus: expected object");
    return res as LlmAvailabilityResult;
  },
  async llmGetRouterStatus(): Promise<RouterStatusResult> {
    const res = await this.call<unknown>("llm.getRouterStatus", {});
    if (typeof res !== "object" || res === null)
      throw new Error("llm.getRouterStatus: expected object");
    return res as RouterStatusResult;
  },
  async llmPullModel(provider, modelName) {
    return await this.call("llm.pullModel", { provider, modelName });
  },
  async llmCancelPull(pullId) {
    return await this.call("llm.cancelPull", { pullId });
  },
  async llmLoadModel(provider, modelName) {
    return await this.call("llm.loadModel", { provider, modelName });
  },
  async llmUnloadModel(provider, modelName) {
    return await this.call("llm.unloadModel", { provider, modelName });
  },
  async llmSetDefault(taskType, provider, modelName) {
    return await this.call("llm.setDefault", { taskType, provider, modelName });
  },
};
