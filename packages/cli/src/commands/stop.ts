import { unlink } from "node:fs/promises";

import { spinner } from "@clack/prompts";

import { envGet } from "../env.ts";
import { gatewayStatePath, readGatewayState } from "../lib/gateway-process.ts";
import {
  isNimbusGatewayImage,
  type LookupProcessImage,
  lookupProcessImage,
  type ProcessImageLookup,
} from "../lib/process-identity.ts";
import { getCliPlatformPaths } from "../paths.ts";

export type StopDecision =
  | { action: "no-state"; reason: "no gateway state recorded" }
  | { action: "signal"; pid: number };

export function decideStopAction(state: { pid: number } | undefined): StopDecision {
  if (state === undefined) {
    return { action: "no-state", reason: "no gateway state recorded" };
  }
  return { action: "signal", pid: state.pid };
}

/**
 * The outside world `runStop` reaches, injectable for its tests: production passes nothing and
 * gets the real process lookup, `process.kill`, the real state-file delete and the host platform.
 */
export type StopDeps = {
  readonly lookupProcessImage: LookupProcessImage;
  readonly kill: (pid: number, signal: NodeJS.Signals) => void;
  readonly removeStateFile: () => Promise<void>;
  readonly platform: NodeJS.Platform;
};

/**
 * What the recorded pid turned out to be. Only `"gateway"` is ever signalled; a failed lookup is
 * `"unknown"` and is never signalled — a wrong "no" leaves a gateway running, a wrong "yes" kills
 * someone else's process.
 */
type StopTarget =
  | { readonly kind: "gateway" }
  | { readonly kind: "dead" }
  | { readonly kind: "foreign"; readonly image: string }
  | { readonly kind: "unknown"; readonly detail: string };

async function identifyStopTarget(pid: number, deps: StopDeps): Promise<StopTarget> {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    // `process.kill(0, …)` on POSIX signals the caller's whole process group.
    return { kind: "unknown", detail: `pid ${String(pid)} is not a process id` };
  }
  let found: ProcessImageLookup;
  try {
    found = await deps.lookupProcessImage(pid);
  } catch (e) {
    return { kind: "unknown", detail: e instanceof Error ? e.message : String(e) };
  }
  if (found.status === "dead") {
    return { kind: "dead" };
  }
  if (found.status === "unknown") {
    return { kind: "unknown", detail: found.detail };
  }
  const override = envGet("NIMBUS_GATEWAY_EXECUTABLE");
  return isNimbusGatewayImage(found.image, deps.platform, override)
    ? { kind: "gateway" }
    : { kind: "foreign", image: found.image };
}

export async function runStop(_args: string[], partialDeps?: Partial<StopDeps>): Promise<void> {
  const paths = getCliPlatformPaths();
  const deps: StopDeps = {
    lookupProcessImage,
    kill: (pid, signal) => {
      process.kill(pid, signal);
    },
    removeStateFile: async () => {
      await unlink(gatewayStatePath(paths));
    },
    platform: process.platform,
    ...partialDeps,
  };
  const state = await readGatewayState(paths);
  const decision = decideStopAction(state);
  if (decision.action === "no-state") {
    console.log("No gateway state found (is it running?).");
    return;
  }

  const removeState = async (): Promise<void> => {
    try {
      await deps.removeStateFile();
    } catch {
      /* ignore */
    }
  };

  const pid = String(decision.pid);
  const target = await identifyStopTarget(decision.pid, deps);
  if (target.kind === "dead") {
    await removeState();
    console.log(`Gateway pid ${pid} is not running; removed the stale gateway state file.`);
    return;
  }
  if (target.kind === "foreign") {
    await removeState();
    console.log(
      `Pid ${pid} now belongs to ${target.image}, not a Nimbus gateway; it was not signalled. Removed the stale gateway state file.`,
    );
    return;
  }
  if (target.kind === "unknown") {
    console.log(
      `Could not confirm that pid ${pid} is a Nimbus gateway (${target.detail}); nothing was signalled and the gateway state file was kept. If the gateway is still running, end pid ${pid} yourself.`,
    );
    return;
  }

  const s = spinner();
  s.start("Stopping Gateway");

  try {
    deps.kill(decision.pid, "SIGTERM");
  } catch {
    /* process may already be gone */
  }

  await removeState();

  s.stop("Stop signal sent");
}
