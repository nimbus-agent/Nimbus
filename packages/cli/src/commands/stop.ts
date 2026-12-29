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
import { getCliBasePaths } from "../paths.ts";
import { type AskToStop, askGatewayToStop, describeChanges } from "./stop/ask-gateway.ts";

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
 * gets the real process lookup, connection, `process.kill`, state-file delete, clock and platform.
 */
export type StopDeps = {
  readonly lookupProcessImage: LookupProcessImage;
  readonly ask: AskToStop;
  readonly kill: (pid: number, signal: NodeJS.Signals) => void;
  readonly isGone: (pid: number) => boolean;
  readonly removeStateFile: () => Promise<void>;
  readonly platform: NodeJS.Platform;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
};

/** The exit code of a stop the gateway refused: an approved infrastructure change runs. */
export const STOP_REFUSED_EXIT_CODE = 3;

const EXIT_POLL_MS = 100;
/** How long the gateway has to answer. */
const ASK_LIMIT_MS = 5_000;
/**
 * How long the whole command takes at most, but for a slow process lookup. The desktop app ends it after 15 s
 * (`supervisor_run.rs`, `cli_link_real.rs`); nothing there uses `--force`.
 */
const STOP_LIMIT_MS = 12_000;
/** The same while a running change is being ended: its grace, then giving its credential back. */
const FORCED_LIMIT_MS = 25_000;
/** How long before the end a gateway that agreed to stop, and is still there, gets the signal. */
const SIGNAL_LEAD_MS = 2_000;

/** True when there is no such process. "Access denied" is not that: it runs with other rights. */
export function processIsGone(
  pid: number,
  probe: (pid: number, signal: 0) => unknown = (p, s) => process.kill(p, s),
): boolean {
  try {
    probe(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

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

async function identifyStopTarget(
  pid: number,
  deps: Pick<StopDeps, "lookupProcessImage" | "platform">,
): Promise<StopTarget> {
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
  return identifyStopTarget(pid, { lookupProcessImage, platform: process.platform });
}

/** What became of the gateway. */
export type StopOutcome = "stopped" | "refused" | "still-running" | "nothing-to-stop";

/** `nimbus stop [--force]`. */
export async function runStop(args: string[], deps?: Partial<StopDeps>): Promise<void> {
  await stopGateway(args.includes("--force"), deps);
}

export async function stopGateway(
  force: boolean,
  partialDeps?: Partial<StopDeps>,
): Promise<StopOutcome> {
  const paths = getCliBasePaths();
  const deps: StopDeps = {
    lookupProcessImage,
    ask: askGatewayToStop,
    kill: (pid, signal) => {
      process.kill(pid, signal);
    },
    isGone: processIsGone,
    removeStateFile: async () => {
      await unlink(gatewayStatePath(paths));
    },
    platform: process.platform,
    sleep: Bun.sleep,
    now: Date.now,
    ...partialDeps,
  };
  const startedAt = deps.now();
  const state = await readGatewayState(paths);
  const decision = decideStopAction(state);
  if (state === undefined || decision.action === "no-state") {
    console.log("No gateway state found (is it running?).");
    return "nothing-to-stop";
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
    return "nothing-to-stop";
  }
  if (target.kind === "foreign") {
    const removed = await removeState();
    console.log(
      `Pid ${pid} now belongs to ${target.image}, not a Nimbus gateway; it was not signalled. ${staleFileLine(removed)}`,
    );
    return "nothing-to-stop";
  }
  if (target.kind === "unknown") {
    console.log(
      `Could not confirm that pid ${pid} is a Nimbus gateway (${target.detail}); nothing was signalled and the gateway state file was kept. If the gateway is still running, end pid ${pid} yourself.`,
    );
    return "still-running";
  }

  const s = statusSpinner();
  s.start("Stopping Gateway");
  const answer = await deps.ask(state, force, ASK_LIMIT_MS);
  if (answer?.stopping === false) {
    s.stop("Nimbus was not stopped");
    console.error(refusalText(describeChanges(answer.changes)));
    process.exitCode = STOP_REFUSED_EXIT_CODE;
    return "refused";
  }

  // The desktop app and its installer treat a finished stop as a gateway that is gone, and replace its
  // files next; `nimbus db compact` needs its database. So nothing is said before the process is gone.
  const ended = answer?.changes ?? [];
  const limitMs = ended.length > 0 ? FORCED_LIMIT_MS : STOP_LIMIT_MS;
  const until = startedAt + limitMs;
  if (await waitForGatewayExit(decision.pid, answer !== undefined, until, deps)) {
    // A gateway that ended by itself removed its state file; another one may have written its own since.
    if ((await readGatewayState(paths))?.pid === decision.pid) await removeState();
    s.stop("Gateway stopped");
    if (ended.length > 0) {
      console.error(
        `An approved change was running (${describeChanges(ended)}) and may have been cut off. Check the result before you run it again.`,
      );
    }
    return "stopped";
  }
  s.stop(
    `Gateway pid ${pid} is still running after ${String(limitMs / 1000)} s; the gateway state file was kept.`,
  );
  process.exitCode = 1;
  return "still-running";
}

/** The desktop app and the Windows install scripts read the first line, which names the change. */
export function refusalText(changes: string): string {
  return [
    `An approved change is running: ${changes}.`,
    "Run `nimbus stop` again when it is done.",
    "`nimbus stop --force` stops now: it ends the change and can leave the infrastructure partly changed.",
  ].join("\n");
}

/**
 * True once `pid` is dead or no longer a gateway (reused). A gateway that agreed to stop gets until shortly
 * before `until` to end by itself; then, or at once when it could not be asked, it gets the signal. On
 * Windows the signal is `TerminateProcess`, which no process can refuse.
 */
async function waitForGatewayExit(
  pid: number,
  agreed: boolean,
  until: number,
  deps: StopDeps,
): Promise<boolean> {
  if (agreed && (await goneBy(pid, until - SIGNAL_LEAD_MS, deps))) return true;
  // Looked up again: by now the pid can belong to another program.
  const target = await identifyStopTarget(pid, deps);
  if (target.kind === "dead" || target.kind === "foreign") return true;
  if (target.kind === "gateway") {
    try {
      deps.kill(pid, "SIGTERM");
    } catch {
      /* process may already be gone */
    }
  }
  if (await goneBy(pid, until, deps)) return true;
  const last = await identifyStopTarget(pid, deps);
  return last.kind === "dead" || last.kind === "foreign";
}

/** Polls with signal 0, which costs nothing; a `tasklist` takes a third of a second. */
async function goneBy(pid: number, until: number, deps: StopDeps): Promise<boolean> {
  while (!deps.isGone(pid)) {
    if (deps.now() >= until) return false;
    await deps.sleep(EXIT_POLL_MS);
  }
  return true;
}
