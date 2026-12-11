/** Boot-tail helpers split out of `assemble.ts` (file-size cap and cognitive complexity). */
import type { Logger } from "pino";
import type { createIpcServer } from "../../ipc/index.ts";
import type { AgentLatencyRecorder } from "../../telemetry/agent-latency.ts";
import { startTelemetryFlushScheduler } from "../../telemetry/flush-scheduler.ts";
import { GATEWAY_VERSION } from "../../version.ts";
import type { bootPolicyFor } from "../demo-boot.ts";
import type { PlatformPaths } from "../paths.ts";
import { wireUpdaterIntoIpc } from "./updater-boot.ts";

export interface PolicyGatedBackgroundInput {
  readonly bootPolicy: ReturnType<typeof bootPolicyFor>;
  readonly paths: PlatformPaths;
  readonly ipc: ReturnType<typeof createIpcServer>;
  readonly db: Parameters<typeof wireUpdaterIntoIpc>[3];
  readonly syncLogger: Logger;
  readonly sidecarStops: Array<() => void>;
  readonly agentLatencyRecorder: AgentLatencyRecorder;
  readonly gatewayAssemblyMs: number;
}

/** The updater startup check and the telemetry flush, each only when the boot policy allows it. */
export function startPolicyGatedBackgroundWork(i: PolicyGatedBackgroundInput): void {
  if (i.bootPolicy.updaterStartupCheck) {
    wireUpdaterIntoIpc(i.paths.configDir, i.ipc, i.syncLogger, i.db);
  }
  if (i.bootPolicy.telemetryFlush) {
    const telemetryStop = startTelemetryFlushScheduler({
      dataDir: i.paths.dataDir,
      configDir: i.paths.configDir,
      getDatabase: () => i.db,
      gatewayVersion: GATEWAY_VERSION,
      logger: i.syncLogger,
      coldStartMs: i.gatewayAssemblyMs,
      agentLatencyRecorder: i.agentLatencyRecorder,
    });
    i.sidecarStops.push(telemetryStop.stop);
  }
}

/** Runs every registered sidecar stop, ignoring one that throws so the rest still run. */
export function runSidecarStops(stops: ReadonlyArray<() => void>): void {
  for (const s of stops) {
    try {
      s();
    } catch {
      /* ignore */
    }
  }
}
