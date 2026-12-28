import type { ToolExecutor } from "../../engine/executor.ts";
import type { dispatchDataRpc } from "../data-rpc.ts";

export const testKdf = { t: 1, m: 1024, p: 1 } as const;

export function emptyCtx(): Parameters<typeof dispatchDataRpc>[2] {
  return { index: undefined, vault: undefined, platform: "linux", nimbusVersion: "0.0.0-test" };
}

export function approvingExecutor(): ToolExecutor {
  return {
    gate: async () => "proceed" as const,
    execute: async () => ({ status: "ok" as const }),
  } as unknown as ToolExecutor;
}
