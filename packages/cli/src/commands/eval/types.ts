/** The seams of `nimbus eval` and what one run of the eval role returns. */

import type { GatewayLaunchPlan } from "../../lib/resolve-gateway-launch.ts";
import type { PackCall } from "../pack.ts";

export interface EvalSpawnResult {
  code: number | null;
  stdout: Uint8Array;
  stderr: Uint8Array;
  timedOut: boolean;
}

export interface EvalCliDeps {
  launch: () => GatewayLaunchPlan;
  spawnRole: (
    cmd: string[],
    cwd: string | undefined,
    timeoutMs: number,
  ) => Promise<EvalSpawnResult>;
  log: (s: string) => void;
  err: (s: string) => void;
  /** `--extension` / `--installed` only; defaults to the real terminal check. */
  isTTY?: () => boolean;
  /** `--extension` / `--installed` only; defaults to the terminal-only consent client. */
  withClient?: <T>(fn: (call: PackCall) => Promise<T>) => Promise<T>;
}
