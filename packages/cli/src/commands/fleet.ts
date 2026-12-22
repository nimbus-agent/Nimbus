import { jsonRpcErrorCode } from "@nimbus-dev/client";
import { BATCH_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { withGatewayIpc } from "../lib/with-gateway-ipc.ts";
import { type ParsedFleetArgs, parseFleetArgs } from "./fleet/args.ts";
import { runBriefs, runDigest, runShow } from "./fleet/briefs.ts";
import { FLEET_EXIT_CODES } from "./fleet/exit-codes.ts";
import { runList, runStatus } from "./fleet/jobs.ts";
import { runRun } from "./fleet/run-now.ts";
import type { FleetIpc, OutcomeSink } from "./fleet/wire-types.ts";

export {
  type FleetBriefsArgs,
  type FleetDigestArgs,
  type FleetListArgs,
  type FleetRunArgs,
  type FleetShowArgs,
  type FleetStatusArgs,
  type ParsedFleetArgs,
  parseFleetArgs,
} from "./fleet/args.ts";
export { FLEET_EXIT_CODES } from "./fleet/exit-codes.ts";
export type { FleetIpc, OutcomeSink } from "./fleet/wire-types.ts";

const USAGE = `Usage: nimbus fleet <status|list|briefs|show|run|digest> [options]

  status                        report [fleet] config and a live host-activity probe
  list                          list every configured job and its last-run state
  briefs [--limit N] [--job ID] [--subject KEY]  list synthesised briefs, most recent first
  show <id>                     print one brief's full markdown body
  run <job> [--force]           run one configured job right now, bypassing its schedule — naming
                                 the job skips both its interval and any failure backoff
  digest [--since <duration>]   what moved since the window began (default 24h)

  --json                        machine-readable output (every subcommand)
  --force (run only)            run now even if the host is on battery or in use. That is ALL it
                                 does: it does NOT bypass the schedule (naming the job does), nor
                                 [fleet] enabled, org policy, agent eligibility, or the remote call
                                 budget — those are refused the same way with or without --force.
`;

const defaultSink: OutcomeSink = {
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
};

/**
 * Translate a thrown gateway RPC error into an exit code. ONE definition, used for every
 * subcommand via `runFleetCommand`'s single catch — not just `run`: `fleet.show`/`fleet.briefs`
 * throw the same `-32000` ("fleet: store not available") that `fleet.runNow` throws when no
 * scheduler is wired, and `fleet.show`/`fleet.runNow` both throw `-32602` for a bad/unresolvable
 * param (an unknown job name, a malformed id). Duplicating this per subcommand is exactly how the
 * two drifted before: `run` translated both codes and every other subcommand fell through to
 * `runFleet`'s outer catch, which always reports `disabled` — so a `fleet.show -32602` looked
 * identical to a `fleet.show -32000`, when only the latter is really "the fleet is disabled".
 */
function exitCodeForRpcError(e: unknown): number {
  return jsonRpcErrorCode(e) === -32602 ? FLEET_EXIT_CODES.notFound : FLEET_EXIT_CODES.disabled;
}

/** Execute a parsed fleet subcommand over an injected client (test entry point + runtime path). */
export async function runFleetCommand(
  client: FleetIpc,
  cmd: ParsedFleetArgs,
  sink: OutcomeSink = defaultSink,
): Promise<number> {
  try {
    switch (cmd.sub) {
      case "status":
        return await runStatus(client, cmd.json, sink);
      case "list":
        return await runList(client, cmd.json, sink);
      case "briefs":
        return await runBriefs(client, cmd, sink);
      case "show":
        return await runShow(client, cmd, sink);
      case "run":
        return await runRun(client, cmd, sink);
      case "digest":
        return await runDigest(client, cmd, sink);
    }
  } catch (e) {
    sink.err(`${e instanceof Error ? e.message : String(e)}\n`);
    return exitCodeForRpcError(e);
  }
}

/**
 * Seams `runFleet` needs from the outside world, injected so the orchestration is testable
 * without a live Gateway. The defaults are the real thing; production callers pass nothing.
 */
export interface RunFleetDeps {
  readonly runWithClient: <T>(fn: (c: FleetIpc) => Promise<T>, timeoutMs?: number) => Promise<T>;
  readonly sink: OutcomeSink;
}

const defaultDeps: RunFleetDeps = {
  runWithClient: (fn, timeoutMs) =>
    withGatewayIpc(fn as never, undefined, {
      ...(timeoutMs === undefined ? {} : { requestTimeoutMs: timeoutMs }),
    }) as never,
  sink: defaultSink,
};

export async function runFleet(args: string[], deps: RunFleetDeps = defaultDeps): Promise<number> {
  const parsed = parseFleetArgs(args);
  if (parsed === undefined) {
    deps.sink.err(USAGE);
    return FLEET_EXIT_CODES.usage;
  }
  // `run` awaits the WHOLE overnight job (a cold catchup plus synthesis routinely takes minutes,
  // per `FleetScheduler`'s own doc comment), so it needs the batch budget rather than the 30s
  // default the other four read-only subcommands are fine with.
  const timeoutMs = parsed.sub === "run" ? BATCH_RPC_TIMEOUT_MS : undefined;
  try {
    return await deps.runWithClient((c) => runFleetCommand(c, parsed, deps.sink), timeoutMs);
  } catch (e) {
    deps.sink.err(`${e instanceof Error ? e.message : String(e)}\n`);
    return FLEET_EXIT_CODES.disabled;
  }
}
