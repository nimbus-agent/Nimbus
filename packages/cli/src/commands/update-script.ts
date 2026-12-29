import { isProcessAlive, readGatewayState } from "../lib/gateway-process.ts";
import {
  type CliBasePaths,
  type CliPlatformPaths,
  getCliBasePaths,
  requireProfilePaths,
} from "../paths.ts";
import type { InstallShape } from "../update/install-shape.ts";
import { RELEASE_BASE } from "../update/release-download.ts";
import { restartRefusal } from "../update/restart-refusal.ts";
import {
  type GatewayControl,
  runInherited,
  runScriptUpdate,
  type ScriptUpdateDeps,
} from "../update/script-update.ts";
import { NIMBUS_VERSION } from "../version.ts";
import { identifyRecordedGateway, type StopOutcome, type StopTarget, stopGateway } from "./stop.ts";

/** What the production wiring reaches outside this module; tests replace any of it. */
export interface ScriptUpdateWiring {
  readonly recordedPid: () => Promise<number | undefined>;
  readonly identify: (pid: number) => Promise<StopTarget>;
  /** False when the gateway refused. */
  readonly stop: () => Promise<boolean>;
  readonly isAlive: (pid: number) => boolean;
  /** Why this process could not start the gateway again after stopping it, or null. */
  readonly restartRefusal?: () => Promise<string | null>;
  readonly update: (deps: ScriptUpdateDeps) => Promise<number>;
  readonly write: (text: string) => void;
}

/** Where the production wiring reaches; a test points it at a temp dir and fakes. */
export interface ProductionReach {
  readonly paths: () => CliBasePaths;
  /** The profile's folders, for the check that the gateway could be started again. */
  readonly profilePaths: () => CliPlatformPaths;
  readonly readState: (paths: CliBasePaths) => Promise<{ readonly pid: number } | undefined>;
  readonly stopGateway: (force: boolean) => Promise<StopOutcome>;
  readonly out: { write(text: string): unknown };
}

const DEFAULT_PRODUCTION_REACH: ProductionReach = {
  paths: getCliBasePaths,
  profilePaths: requireProfilePaths,
  readState: readGatewayState,
  stopGateway,
  out: process.stdout,
};

/** The production wiring. `paths` stays lazy: resolving it can refuse (a bad demo root). */
export function productionWiring(
  reach: ProductionReach = DEFAULT_PRODUCTION_REACH,
): ScriptUpdateWiring {
  return {
    recordedPid: async () => (await reach.readState(reach.paths()))?.pid,
    identify: identifyRecordedGateway,
    stop: async () => (await reach.stopGateway(false)) !== "refused",
    isAlive: isProcessAlive,
    restartRefusal: () => restartRefusal(reach.profilePaths()),
    update: runScriptUpdate,
    write: (text) => {
      reach.out.write(text);
    },
  };
}

/**
 * The gateway as the update sees it. Only a pid that IS the gateway counts: a stale gateway.json
 * naming a reused pid is "not running" (nimbus stop would refuse to signal it, and the wait would
 * time out), and a pid whose image cannot be read stops the update before anything is stopped or
 * installed.
 */
export function gatewayControl(w: ScriptUpdateWiring): GatewayControl {
  return {
    runningPid: async () => {
      const pid = await w.recordedPid();
      if (pid === undefined) return undefined;
      const target = await w.identify(pid);
      if (target.kind === "gateway") return pid;
      if (target.kind === "unknown") {
        throw new Error(
          `cannot tell whether pid ${pid} is the gateway (${target.detail}); run \`nimbus stop\` and retry`,
        );
      }
      return undefined;
    },
    stop: w.stop,
    isAlive: w.isAlive,
    ...(w.restartRefusal === undefined ? {} : { restartRefusal: w.restartRefusal }),
  };
}

/** The production wiring of `runScriptUpdate` for `nimbus update` (Phase 9 slice 7b). */
export async function runScriptUpdateCommand(
  shape: InstallShape,
  yes: boolean,
  readLine: () => Promise<string>,
  wiring: Partial<ScriptUpdateWiring> = {},
): Promise<number> {
  const w: ScriptUpdateWiring = { ...productionWiring(), ...wiring };
  try {
    return await w.update({
      shape,
      currentVersion: NIMBUS_VERSION,
      source: { base: RELEASE_BASE, fetch: (url, init) => fetch(url, init) },
      gateway: gatewayControl(w),
      run: runInherited,
      confirm: async () => {
        if (yes) return true;
        w.write("Install it now? [y/N] ");
        return /^y(es)?$/i.test((await readLine()).trim());
      },
      log: (line) => console.log(line),
    });
  } catch (err) {
    console.error(`nimbus update: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
