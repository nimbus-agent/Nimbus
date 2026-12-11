import { isProcessAlive, readGatewayState } from "../lib/gateway-process.ts";
import { getCliPlatformPaths } from "../paths.ts";
import type { InstallShape } from "../update/install-shape.ts";
import { RELEASE_BASE } from "../update/release-download.ts";
import { type GatewayControl, runInherited, runScriptUpdate } from "../update/script-update.ts";
import { NIMBUS_VERSION } from "../version.ts";
import { identifyRecordedGateway, runStop } from "./stop.ts";

/** The production wiring of `runScriptUpdate` for `nimbus update` (Phase 9 slice 7b). */
export async function runScriptUpdateCommand(
  shape: InstallShape,
  yes: boolean,
  readLine: () => Promise<string>,
): Promise<number> {
  const paths = getCliPlatformPaths();
  const gateway: GatewayControl = {
    // Only a pid that IS the gateway counts: a stale gateway.json naming a reused pid is "not
    // running" (nimbus stop would refuse to signal it, and the wait would time out), and a pid
    // whose image cannot be read stops the update before anything is stopped or installed.
    runningPid: async () => {
      const state = await readGatewayState(paths);
      if (state === undefined) return undefined;
      const target = await identifyRecordedGateway(state.pid);
      if (target.kind === "gateway") return state.pid;
      if (target.kind === "unknown") {
        throw new Error(
          `cannot tell whether pid ${state.pid} is the gateway (${target.detail}); run \`nimbus stop\` and retry`,
        );
      }
      return undefined;
    },
    stop: async () => {
      await runStop([]);
    },
    isAlive: isProcessAlive,
  };
  try {
    return await runScriptUpdate({
      shape,
      currentVersion: NIMBUS_VERSION,
      source: { base: RELEASE_BASE, fetch: (url, init) => fetch(url, init) },
      gateway,
      run: runInherited,
      confirm: async () => {
        if (yes) return true;
        process.stdout.write("Install it now? [y/N] ");
        return /^y(es)?$/i.test((await readLine()).trim());
      },
      log: (line) => console.log(line),
    });
  } catch (err) {
    console.error(`nimbus update: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
