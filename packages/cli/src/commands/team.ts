import { isNamespaceNotFound } from "../lib/feature-not-configured.ts";
import { gatewayNotRunningMessage } from "../lib/gateway-not-running.ts";
import { type GatewayStateFile, readGatewayState } from "../lib/gateway-process.ts";
import { registerDefaultConsentHandler } from "../lib/interactive-ipc-handlers.ts";
import { createIpcClient } from "../lib/rpc-timeouts.ts";
import { getCliBasePaths } from "../paths.ts";
import { parseTeamArgs } from "./team/args.ts";
import { requestTimeoutFor } from "./team/ask-person.ts";
import { runTeamFederationRpc } from "./team/federation-rpc.ts";
import { listenForRequests } from "./team/listen.ts";
import type { TeamClient, TeamCommand, TeamRpcClient } from "./team/types.ts";
import { runTeamVaultRpc } from "./team/vault-rpc.ts";

export { parseTeamArgs } from "./team/args.ts";
export { renderAuditTable, runTeamFederationRpc } from "./team/federation-rpc.ts";
export type { TeamClient, TeamCommand, TeamRpcClient } from "./team/types.ts";
export { runTeamVaultRpc } from "./team/vault-rpc.ts";

/**
 * Parse + execute a team-vault / invoke / delegation subcommand over an injected client (test entry
 * point). Federation subcommands are tested directly via the exported `runTeamFederationRpc`.
 */
export async function runTeamCommand(
  argv: string[],
  deps: { client: TeamRpcClient },
): Promise<void> {
  const cmd = parseTeamArgs(argv);
  const handled = await runTeamVaultRpc(deps.client, cmd);
  if (!handled) throw new Error(`runTeamCommand does not handle subcommand: ${cmd.kind}`);
}

/**
 * Post-connect dispatch: team-vault / invoke / delegation subcommands first, then the long-lived
 * `listen` loop, otherwise the federation subcommands — always disconnecting afterwards. The
 * `listen` seam is injected so a test can cover its branch without waiting for requests; {@link
 * runTeamWithIo} passes the real {@link listenForRequests}.
 */
export async function dispatchTeamCommand(
  client: TeamClient,
  cmd: TeamCommand,
  listen: (client: TeamClient) => Promise<void>,
): Promise<void> {
  try {
    if (await runTeamVaultRpc(client, cmd)) {
      return;
    }
    if (cmd.kind === "listen") {
      await listen(client);
      return;
    }
    await runTeamFederationRpc(client, cmd);
  } finally {
    await client.disconnect().catch(() => {});
  }
}

/**
 * The namespaces `nimbus team` calls that a gateway registers only with federation on. A gateway
 * without it answers them "Method not found", which read as a broken command (`nimbus team` on a
 * fresh install printed `Method not found: federation.discover`).
 */
const FEDERATION_NAMESPACES = ["federation", "teamvault", "scheduling"] as const;

/**
 * Methods outside those namespaces that the gateway also serves only with federation on, named
 * one by one: `team.auditMerged` (`nimbus team audit`) is a federation handler
 * (`packages/gateway/src/ipc/federation-rpc.ts`), while `team.purge` and `team.revokePeer` are
 * served without federation, so the whole `team` namespace must not be listed above.
 */
const FEDERATION_ONLY_METHODS: ReadonlySet<string> = new Set(["team.auditMerged"]);

const NOT_FOUND_PREFIX = "Method not found: ";

/** What to tell the person when `e` is such an answer; `undefined` for every other error. */
export function teamNotEnabledLine(e: unknown): string | undefined {
  if (!(e instanceof Error)) return undefined;
  const method = e.message.slice(NOT_FOUND_PREFIX.length);
  const needsFederation =
    FEDERATION_NAMESPACES.some((n) => isNamespaceNotFound(e, n)) ||
    (isNamespaceNotFound(e, "team") && FEDERATION_ONLY_METHODS.has(method));
  if (!needsFederation) return undefined;
  return `This gateway does not serve ${method}: team federation is not enabled. Set enabled = true under [federation] in nimbus.toml, then restart the gateway (nimbus stop, nimbus start).`;
}

/** I/O seams for {@link runTeam}, injectable so the orchestration (parse-error exit, gateway-down
 *  exit, connect → dispatch → disconnect) is unit-testable; {@link runTeam} wires the real ones. */
export interface RunTeamIo {
  readGatewayState: () => Promise<GatewayStateFile | undefined>;
  makeClient: (socketPath: string, requestTimeoutMs?: number) => TeamClient;
  exit: (code: number) => never;
}

/**
 * The team subcommand orchestration over injected I/O seams: parse → (error → exit 1) →
 * read gateway state → (down → exit 1) → connect → dispatch → disconnect. All branch logic lives
 * here (and in {@link dispatchTeamCommand}); the exported {@link runTeam} is the thin shell that
 * binds the real seams.
 */
export async function runTeamWithIo(argv: string[], io: RunTeamIo): Promise<void> {
  let cmd: TeamCommand;
  try {
    cmd = parseTeamArgs(argv);
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    return io.exit(1);
  }

  const state = await io.readGatewayState();
  if (state === undefined) {
    process.stderr.write(`${gatewayNotRunningMessage(getCliBasePaths().demo === true)}\n`);
    return io.exit(1);
  }
  const client = io.makeClient(state.socketPath, requestTimeoutFor(cmd));
  await client.connect();
  try {
    await dispatchTeamCommand(client, cmd, listenForRequests);
  } catch (e) {
    const line = teamNotEnabledLine(e);
    if (line === undefined) throw e;
    process.stderr.write(`${line}\n`);
    return io.exit(1);
  }
}

const REAL_TEAM_IO: RunTeamIo = {
  readGatewayState: () => readGatewayState(getCliBasePaths()),
  makeClient: (socketPath, requestTimeoutMs) => {
    const client = createIpcClient(socketPath, requestTimeoutMs);
    // Storing a team secret asks you first: with nobody to show that question, the command could only time out.
    registerDefaultConsentHandler(client);
    return client;
  },
  exit: (code) => process.exit(code),
};

export async function runTeam(argv: string[]): Promise<void> {
  await runTeamWithIo(argv, REAL_TEAM_IO);
}
