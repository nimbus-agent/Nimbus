/** Extensions and workflows. */

import type {
  ExtensionListResult,
  WorkflowListResult,
  WorkflowListRunsResult,
  WorkflowRunParams,
  WorkflowRunResult,
  WorkflowSaveResult,
} from "../types";
import type { NimbusIpcClient } from "./client-types";

export const automationMethods: Pick<
  NimbusIpcClient,
  | "extensionList"
  | "extensionEnable"
  | "extensionDisable"
  | "extensionRemove"
  | "workflowList"
  | "workflowListRuns"
  | "workflowSave"
  | "workflowDelete"
  | "workflowRun"
> &
  ThisType<NimbusIpcClient> = {
  async extensionList(): Promise<ExtensionListResult> {
    const res = await this.call<unknown>("extension.list", {});
    if (typeof res !== "object" || res === null) throw new Error("extension.list: expected object");
    return res as ExtensionListResult;
  },
  async extensionEnable(id: string): Promise<{ ok: boolean }> {
    return await this.call<{ ok: boolean }>("extension.enable", { id });
  },
  async extensionDisable(id: string): Promise<{ ok: boolean }> {
    return await this.call<{ ok: boolean }>("extension.disable", { id });
  },
  async extensionRemove(id: string): Promise<{ ok: boolean; orphanedDependencies?: string[] }> {
    return await this.call<{ ok: boolean; orphanedDependencies?: string[] }>("extension.remove", {
      id,
    });
  },
  async workflowList(): Promise<WorkflowListResult> {
    const res = await this.call<unknown>("workflow.list", {});
    if (typeof res !== "object" || res === null) throw new Error("workflow.list: expected object");
    return res as WorkflowListResult;
  },
  async workflowListRuns(workflowName: string, limit: number): Promise<WorkflowListRunsResult> {
    const res = await this.call<unknown>("workflow.listRuns", { workflowName, limit });
    if (
      typeof res !== "object" ||
      res === null ||
      !Array.isArray((res as WorkflowListRunsResult).runs)
    ) {
      throw new Error("workflow.listRuns: expected { runs: [] }");
    }
    return res as WorkflowListRunsResult;
  },
  async workflowSave(params: {
    name: string;
    description?: string;
    stepsJson: string;
    schedule?: string;
    scheduleTz?: string;
  }): Promise<WorkflowSaveResult> {
    return await this.call<WorkflowSaveResult>("workflow.save", {
      ...params,
      description: params.description ?? null,
    });
  },
  async workflowDelete(name: string): Promise<{ ok: boolean }> {
    return await this.call<{ ok: boolean }>("workflow.delete", { name });
  },
  async workflowRun(params: WorkflowRunParams): Promise<WorkflowRunResult> {
    return await this.call<WorkflowRunResult>("workflow.run", params);
  },
};
