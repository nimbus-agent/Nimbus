import type { IPCClient } from "../ipc-client/index.ts";
import { getCliBasePaths } from "../paths.ts";
import { briefTextFor, renderAgentBrief } from "./agent-brief-render.ts";
import {
  type AgentBriefRequest,
  type AgentBriefResult,
  requestAgentBrief,
} from "./agent-brief-request.ts";
import { CliExit } from "./cli-exit.ts";
import { declareCliClientKind } from "./declare-client-kind.ts";
import { disconnectQuietly } from "./disconnect-quietly.ts";
import { GatewayNotRunningError, gatewayNotRunningMessage } from "./gateway-not-running.ts";
import { readGatewayState } from "./gateway-process.ts";
import { registerInteractiveCliIpcHandlers } from "./interactive-ipc-handlers.ts";
import { ProvingIpcClient } from "./ipc-proof/proving-ipc-client.ts";

/** Everything an agent-brief command's connection needs beside the brief request itself. */
type BriefCommand<B> = AgentBriefRequest<B> & {
  /**
   * Declare this connection as the owner's CLI once more, before the `agents.*` call. For the briefs
   * the gateway serves (or fills) only for a local owner (`cli`/`ui`), such as `nimbus security`, and
   * `nimbus excellence`'s security lane. The client declares `cli` on every connect by itself
   * (`ProvingIpcClient`), so this only costs a round trip when that declaration got no answer.
   * Best-effort, as `declareCliClientKind` is: an older gateway or a failed declare leaves the
   * connection `unknown`, and the brief refused or the lane withheld.
   */
  readonly declareCli?: boolean;
  /**
   * Runs once the connection stands, BEFORE the wait for the brief begins: a `--refresh` pass can take
   * minutes, which the brief's own timeout must not count.
   */
  readonly beforeCall?: ((client: IPCClient) => Promise<void>) | undefined;
};

/**
 * The opening every agent-brief command shares: read the gateway state and build — not connect —
 * an IPC client for it. With no gateway running, prints the not-running message (the demo
 * gateway's, under `--demo`) and exits 1 before any connection is attempted. `demo` is
 * `CliBasePaths.demo === true`: the flag `renderAgentBrief` takes, and `briefTextFor` as
 * `{ demo }`.
 */
export async function agentBriefClientOrExit(): Promise<{ client: IPCClient; demo: boolean }> {
  const paths = getCliBasePaths();
  const state = await readGatewayState(paths);
  if (state === undefined) {
    process.stderr.write(`${gatewayNotRunningMessage(paths.demo === true)}\n`);
    throw new CliExit(1);
  }
  return { client: new ProvingIpcClient(state.socketPath), demo: paths.demo === true };
}

/**
 * The connection around one agent brief: read the gateway state (exit 1 if not running), connect the
 * IPC client, ask for the brief and wait for it (`requestAgentBrief`), then hand it to `consume`.
 * `consume` runs INSIDE the connection, so whatever it prints is written before the disconnect. On
 * error: stderr + exit 2, or 1 when nothing listens on the socket. Always disconnects in `finally`.
 */
export async function withAgentBrief<B, R>(
  cmd: BriefCommand<B>,
  consume: (result: AgentBriefResult<B>, demo: boolean) => R,
): Promise<R> {
  const { client, demo } = await agentBriefClientOrExit();
  try {
    // Connect + handler registration live inside the boundary so a stale
    // socket or setup failure still hits the stderr + exit(2) path and the
    // finally disconnect, rather than escaping uncaught.
    await client.connect();
    if (cmd.declareCli === true) await declareCliClientKind(client);
    registerInteractiveCliIpcHandlers(client);
    await cmd.beforeCall?.(client);
    return consume(await requestAgentBrief(client, cmd), demo);
  } catch (err) {
    // A CliExit raised inside the try (renderAgentBrief's empty-index hint, or a command's own
    // `beforeCall` / `consume`) already wrote its own message and carries its own code. Re-labelling
    // it here would print a stray "exit 1" and turn exit 1 into exit 2 — which is what the
    // stubbed-exit tests pinned by accident for months.
    if (err instanceof CliExit) throw err;
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    // Nothing listens on the socket: the same state as no `gateway.json`, so the same exit code.
    throw new CliExit(err instanceof GatewayNotRunningError ? 1 : 2);
  } finally {
    // Safe even when connect() failed: IPCClient.disconnect() guards a null socket.
    await disconnectQuietly(client);
  }
}

/**
 * Run an agent CLI command over {@link withAgentBrief}, then render the brief with
 * `renderAgentBrief` (`--json` findings, the empty-index hint + exit 1, or the Markdown). The
 * per-command code supplies only the agent name, call params, brief guard, and the `--json` flag —
 * this collapses the byte-identical dispatcher body shared by the agent commands (catchup, impact, …).
 */
export function runAgentCli<B extends { gaps: readonly { category: string }[] }>(
  opts: BriefCommand<B> & { readonly json: boolean },
): Promise<void> {
  return withAgentBrief(opts, ({ brief, findings }, demo) => {
    renderAgentBrief(brief, findings, opts.json, demo);
  });
}

/**
 * The same round trip for a command that renders the brief ITSELF: `changelog`, `standup` and
 * `oncall` pick a `--format` transform (or `--json`) over the result, which `renderAgentBrief`
 * cannot. Calls `agents.<agentName>` with `callParams` verbatim and resolves to the raw
 * `{ brief, findings }` — demo-safe commands in the Markdown only (`briefTextFor`); `findings`, the
 * `--json` output, is untouched. Same exit codes as {@link runAgentCli}: `CliExit(1)` when no
 * gateway is running (also when nothing listens on the socket a dead one left), `CliExit(2)` after
 * printing the error for any later failure, any other failed connect included. `opts.declareCli` declares the connection `cli` first (see
 * {@link BriefCommand}).
 */
export function fetchAgentBrief<B>(
  agentName: string,
  callParams: Record<string, unknown>,
  guard: (x: unknown) => x is B,
  opts: { declareCli?: boolean } = {},
): Promise<AgentBriefResult<B>> {
  return withAgentBrief({ agentName, callParams, guard, ...opts }, (result, demo) => ({
    ...result,
    brief: briefTextFor(result.brief, { demo }),
  }));
}
