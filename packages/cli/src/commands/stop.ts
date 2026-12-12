import { unlink } from "node:fs/promises";

import { envGet } from "../env.ts";
import { gatewayStatePath, readGatewayState } from "../lib/gateway-process.ts";
import {
  isNimbusGatewayImage,
  type LookupProcessImage,
  lookupProcessImage,
  type ProcessImageLookup,
} from "../lib/process-identity.ts";
import { statusSpinner } from "../lib/status-spinner.ts";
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
  readonly sleep: (ms: number) => Promise<void>;
  /** How long to wait for the signalled gateway to exit before reporting it still running. */
  readonly exitWaitMs: number;
};

const EXIT_POLL_MS = 100;
const EXIT_WAIT_MS = 10_000;

/**
 * What the recorded pid turned out to be. Only `"gateway"` is ever signalled; a failed lookup is
 * `"unknown"` and is never signalled — a wrong "no" leaves a gateway running, a wrong "yes" kills
 * someone else's process.
 */
export type StopTarget =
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

/**
 * What the pid in gateway.json is, with the real process lookup: `nimbus update` uses it so a
 * stale state file whose pid now belongs to another process does not count as a running gateway.
 */
export async function identifyRecordedGateway(pid: number): Promise<StopTarget> {
  return identifyStopTarget(pid, {
    lookupProcessImage,
    kill: () => undefined,
    removeStateFile: async () => undefined,
    platform: process.platform,
    sleep: Bun.sleep,
    exitWaitMs: EXIT_WAIT_MS,
  });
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
    sleep: Bun.sleep,
    exitWaitMs: EXIT_WAIT_MS,
    ...partialDeps,
  };
  const state = await readGatewayState(paths);
  const decision = decideStopAction(state);
  if (decision.action === "no-state") {
    console.log("No gateway state found (is it running?).");
    return;
  }

  /** True when the state file is gone afterwards (already missing counts as gone). */
  const removeState = async (): Promise<boolean> => {
    try {
      await deps.removeStateFile();
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ENOENT";
    }
  };
  const staleFileLine = (removed: boolean): string =>
    removed
      ? "Removed the stale gateway state file."
      : `The stale gateway state file could not be removed and remains at ${gatewayStatePath(paths)}.`;

  const pid = String(decision.pid);
  const target = await identifyStopTarget(decision.pid, deps);
  if (target.kind === "dead") {
    const removed = await removeState();
    console.log(`Gateway pid ${pid} is not running. ${staleFileLine(removed)}`);
    return;
  }
  if (target.kind === "foreign") {
    const removed = await removeState();
    console.log(
      `Pid ${pid} now belongs to ${target.image}, not a Nimbus gateway; it was not signalled. ${staleFileLine(removed)}`,
    );
    return;
  }
  if (target.kind === "unknown") {
    console.log(
      `Could not confirm that pid ${pid} is a Nimbus gateway (${target.detail}); nothing was signalled and the gateway state file was kept. If the gateway is still running, end pid ${pid} yourself.`,
    );
    return;
  }

  const s = statusSpinner();
  s.start("Stopping Gateway");

  try {
    deps.kill(decision.pid, "SIGTERM");
  } catch {
    /* process may already be gone */
  }

  // The signal only starts the exit (on Windows it is an asynchronous TerminateProcess). The
  // desktop app and its installer treat a finished stop as a gateway that is gone, and replace its
  // files next, so wait for the pid to stop being a gateway before saying so.
  if (await waitForGatewayExit(decision.pid, deps)) {
    await removeState();
    s.stop("Gateway stopped");
    return;
  }
  s.stop(
    `Stop signal sent, but gateway pid ${pid} is still running after ${String(Math.round(deps.exitWaitMs / 1000))} s; the gateway state file was kept.`,
  );
  process.exitCode = 1;
}

/** True once `pid` is dead or no longer a gateway (reused), polled until `exitWaitMs`. */
async function waitForGatewayExit(pid: number, deps: StopDeps): Promise<boolean> {
  const rounds = Math.max(1, Math.ceil(deps.exitWaitMs / EXIT_POLL_MS));
  for (let i = 0; i < rounds; i++) {
    const target = await identifyStopTarget(pid, deps);
    if (target.kind === "dead" || target.kind === "foreign") return true;
    await deps.sleep(EXIT_POLL_MS);
  }
  const last = await identifyStopTarget(pid, deps);
  return last.kind === "dead" || last.kind === "foreign";
}
