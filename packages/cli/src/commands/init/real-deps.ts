/** The real effects behind `nimbus init`: the Gateway, the terminal prompts and the log directory. */

import { confirm, isCancel, select } from "@clack/prompts";
import { readGatewayState } from "../../lib/gateway-process.ts";
import { isMethodNotFound } from "../../lib/rpc-errors.ts";
import { INTERACTIVE_RPC_TIMEOUT_MS } from "../../lib/rpc-timeouts.ts";
import { gatewayRestartRefusal } from "../../lib/sealed-vault.ts";
import { needsPassphrase } from "../../lib/vault-unlock.ts";
import { withGatewayIpc } from "../../lib/with-gateway-ipc.ts";
import { type CliPlatformPaths, requireProfilePaths } from "../../paths.ts";
import {
  type ConnectorDetectDeps,
  defaultConnectorDetectDeps,
  runConnectorDetect,
  summarizeLocalLogins,
} from "../connector-detect.ts";
import { installPackInteractive } from "../pack.ts";
import { type RunStartOptions, runStart } from "../start.ts";
import { identifyRecordedGateway, runStop, type StopTarget } from "../stop.ts";
import { runWow } from "../wow.ts";
import { readGatewayLogTail } from "./gateway-log.ts";
import type { DemoSymbolLike, InitDeps, RestartCheck } from "./types.ts";

/** How long a just-started gateway may take to register itself. */
const GATEWAY_STATE_SETTLE_MS = 5_000;
const GATEWAY_STATE_POLL_MS = 50;

export type GatewayStateWait = {
  /** Resolves to the gateway state, or undefined while it is not there yet. */
  readState: () => Promise<unknown>;
  timeoutMs?: number;
  pollMs?: number;
  /** Seams so the loop is testable without a real clock. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Wait for the gateway to register itself, bounded.
 *
 * The gateway binds its IPC socket and only THEN writes the state file
 * (`gateway/src/index.ts`: `await platform.ipc.start()` precedes
 * `writeGatewayStateFile`), so `runStart` — which returns as soon as the
 * socket answers — can hand back a healthy gateway whose state file is a few
 * milliseconds away. Everything `init` does next goes through
 * `withGatewayIpc`, which reads that file, so a one-shot check here would
 * report a working machine as "the Gateway never became ready". Now that that
 * verdict exits non-zero, guessing it is not an option.
 */
export async function awaitGatewayState(w: GatewayStateWait): Promise<boolean> {
  const timeoutMs = w.timeoutMs ?? GATEWAY_STATE_SETTLE_MS;
  const pollMs = w.pollMs ?? GATEWAY_STATE_POLL_MS;
  const now = w.now ?? Date.now;
  const sleep = w.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const start = now();
  for (;;) {
    if ((await w.readState()) !== undefined) {
      return true;
    }
    if (now() - start >= timeoutMs) {
      return false;
    }
    await sleep(pollMs); // NOSONAR S9382: bounded poll — each sleep paces the next state read, and the loop ends on the first read that finds the state
  }
}

/**
 * Validate an `index.demoSymbol` reply.
 *
 * The reply crosses a JSON-RPC boundary, so it is `unknown` here however
 * well-behaved the gateway is. Anything malformed becomes `null` and `init`
 * prints the generic next step — a bad demo hint must never be worse than no
 * demo hint.
 */
export function asDemoSymbol(value: unknown): DemoSymbolLike | null {
  if (value === null || typeof value !== "object") {
    return null;
  }
  const r = value as Record<string, unknown>;
  const file = r["file"];
  const line = r["line"];
  const name = r["name"];
  if (typeof file !== "string" || typeof line !== "number" || !Number.isFinite(line)) {
    return null;
  }
  return { file, line, name: typeof name === "string" ? name : "symbol" };
}

/** Validate a `gateway.restartCheck` reply; null when it is not one, as when the call failed. */
export function asRestartCheck(value: unknown): RestartCheck | null {
  if (value === null || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  const { rootLoaded, pendingApprovals, runningTasks, desktopApp } = r;
  if (
    typeof rootLoaded !== "boolean" ||
    typeof pendingApprovals !== "number" ||
    typeof runningTasks !== "number" ||
    typeof desktopApp !== "boolean"
  ) {
    return null;
  }
  return { rootLoaded, pendingApprovals, runningTasks, desktopApp };
}

/**
 * The calls `defaultInitDeps` makes that reach past `paths`: `runStart` spawns a
 * real gateway, `connectorDetectDeps` asks a running gateway about local logins,
 * `confirm` prompts on the terminal, and `runWow` tours whatever gateway is up.
 */
export type InitEffects = {
  readonly runStart: (args: string[], opts?: RunStartOptions) => Promise<void>;
  /** Stops the gateway this machine's state file names. */
  readonly runStop: (args: string[]) => Promise<void>;
  /** Whether the pid in the state file is a gateway `runStop` would signal. */
  readonly identify: (pid: number) => Promise<StopTarget["kind"]>;
  readonly connectorDetectDeps: (paths: CliPlatformPaths) => ConnectorDetectDeps;
  readonly confirm: (opts: { message: string; initialValue: boolean }) => Promise<unknown>;
  readonly runWow: (args: string[]) => Promise<void>;
  readonly select: (opts: {
    message: string;
    options: { value: string; label: string; hint?: string }[];
  }) => Promise<unknown>;
  /** `nimbus pack install <id>` behind the terminal-only approval handler (`pack.ts`). */
  readonly installPack: (id: string, paths: CliPlatformPaths) => Promise<number>;
};

const REAL_INIT_EFFECTS: InitEffects = {
  runStart,
  runStop,
  identify: async (pid) => (await identifyRecordedGateway(pid)).kind,
  connectorDetectDeps: defaultConnectorDetectDeps,
  confirm,
  runWow,
  select: (opts) => select(opts),
  installPack: installPackInteractive,
};

/**
 * The real effects.
 *
 * `paths` is a parameter rather than a closed-over call so tests can point the
 * gateway-state lookup at a temp directory. It has to be injectable: the state
 * file lives under `dataDir`, which `NIMBUS_CONFIG_DIR` deliberately does NOT
 * relocate, so without this seam these functions would read whatever gateway
 * happens to be running on the developer's machine. `effects` is a parameter for
 * the same reason; production callers pass neither.
 */
export function defaultInitDeps(
  paths: CliPlatformPaths = requireProfilePaths(),
  effects: InitEffects = REAL_INIT_EFFECTS,
): InitDeps {
  return {
    cwd: process.cwd(),
    configDir: paths.configDir,
    gatewayRunning: async () => (await readGatewayState(paths)) !== undefined,
    restartCheck: async (repoRoot) => {
      try {
        const reply = await withGatewayIpc(
          (c) => c.call("gateway.restartCheck", { root: repoRoot }),
          paths,
        );
        return asRestartCheck(reply);
      } catch (e) {
        // An older gateway says it does not know the method. Any other failure is no answer at all.
        if (isMethodNotFound(e)) return null;
        const state = await readGatewayState(paths);
        if (state === undefined) return "unreachable";
        const found = await effects.identify(state.pid);
        // "unknown" may be a live gateway: only a pid known to be something else is left over.
        return found === "gateway" || found === "unknown" ? "silent" : "unreachable";
      }
    },
    restartRefusal: () => gatewayRestartRefusal(paths.configDir),
    restartNeedsPassphrase: () => needsPassphrase(paths),
    confirmRestart: async (preselectYes) => {
      const answer = await effects.confirm({
        message: "Restart the gateway now?",
        initialValue: preselectYes,
      });
      return !isCancel(answer) && answer === true;
    },
    stopGateway: async () => {
      const state = await readGatewayState(paths);
      // runStop drops the state file of a pid it does not recognise as a gateway, without stopping
      // it. A gateway that just answered is no stale file, so that one is left as it is.
      if (state !== undefined && (await effects.identify(state.pid)) !== "gateway") return false;
      await effects.runStop([]);
      // runStop reports a gateway that is still running through process.exitCode; init's own code
      // comes from the outcome. The state file is gone exactly when the gateway is.
      process.exitCode = 0;
      return (await readGatewayState(paths)) === undefined;
    },
    startGateway: async () => {
      // Delegate rather than re-implement: runStart already owns spawning, the
      // readiness wait, and the log-tail diagnostics on failure. It reports
      // failure through process.exitCode, so clear it first — what is read
      // back afterwards has to be runStart's own verdict and nothing else.
      process.exitCode = 0;
      // init prints the fatal error itself, beside its own next steps.
      await effects.runStart(["--no-wizard"], { printFatal: false });
      const startFailed = (process.exitCode ?? 0) !== 0;
      // Clear it again either way: runInit derives init's own code from the
      // outcome, and a stale 1 here would shadow the more specific one.
      process.exitCode = 0;
      if (startFailed) {
        return false;
      }
      // The socket answered. Give the gateway its (millisecond) window to write
      // the state file everything downstream reads. See awaitGatewayState.
      return await awaitGatewayState({ readState: () => readGatewayState(paths) });
    },
    syncFilesystem: async () => {
      await withGatewayIpc((c) => c.call("connector.sync", { serviceId: "filesystem" }), paths);
    },
    demoSymbol: async (repoRoot) =>
      asDemoSymbol(await withGatewayIpc((c) => c.call("index.demoSymbol", { repoRoot }), paths)),
    gatewayLogTail: () => readGatewayLogTail(paths.logDir),
    log: (line) => {
      console.log(line);
    },
    error: (line) => {
      console.error(line);
    },
    inDemoRoot: paths.demo === true,
    interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
    offerLocalAuth: async (interactive) => {
      const detectDeps = effects.connectorDetectDeps(paths);
      if (interactive) {
        await runConnectorDetect([], detectDeps);
        return;
      }
      const line = summarizeLocalLogins(await detectDeps.detect(undefined));
      if (line !== null) console.log(line);
    },
    confirmTour: async () => {
      const answer = await effects.confirm({ message: "Run the tour now?", initialValue: true });
      return !isCancel(answer) && answer === true;
    },
    runTour: () => effects.runWow([]),
    role: {
      interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
      log: (line) => {
        console.log(line);
      },
      error: (line) => {
        console.error(line);
      },
      call: (method, params) => withGatewayIpc((c) => c.call(method, params), paths),
      selectRole: async (choices) => {
        const answer = await effects.select({
          message: "What do you do?",
          options: choices.map((c) => ({ ...c })),
        });
        return isCancel(answer) || typeof answer !== "string" ? undefined : answer;
      },
      installPack: (id) => effects.installPack(id, paths),
      confirmConnect: async (name) => {
        const answer = await effects.confirm({
          message: `Connect ${name} now? (opens your browser; needs your own OAuth client ID)`,
          // No: on a fresh install the client ID is not set, and without it every Yes fails.
          initialValue: false,
        });
        return !isCancel(answer) && answer === true;
      },
      connectorAuth: async (serviceId) => {
        await withGatewayIpc((c) => c.call("connector.auth", { service: serviceId }), paths, {
          requestTimeoutMs: INTERACTIVE_RPC_TIMEOUT_MS,
        });
      },
    },
  };
}
