import { gatewayNotRunningMessage } from "../lib/gateway-not-running.ts";
import { type GatewayStateFile, readGatewayState } from "../lib/gateway-process.ts";
import { ProvingIpcClient } from "../lib/ipc-proof/proving-ipc-client.ts";
import { getCliPlatformPaths } from "../paths.ts";
import { parseTeamArgs } from "./team/args.ts";
import { runConsentListener } from "./team/consent.ts";
import { runTeamFederationRpc } from "./team/federation-rpc.ts";
import type { TeamClient, TeamCommand, TeamRpcClient } from "./team/types.ts";
import { runTeamVaultRpc } from "./team/vault-rpc.ts";

export { parseTeamArgs } from "./team/args.ts";
export {
  handleConsentNotification,
  registerConsentListener,
  runConsentListener,
} from "./team/consent.ts";
export { renderAuditTable, runTeamFederationRpc } from "./team/federation-rpc.ts";
export type { ConfirmPrompt, TeamClient, TeamCommand, TeamRpcClient } from "./team/types.ts";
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
 * `listen` seam is injected (not defaulted) so a test can cover the listen branch without blocking
 * on its run-until-interrupted wait; {@link runTeamWithIo} passes the real {@link
 * runConsentListener}. Exported so the branch + always-disconnect logic is unit-testable with a fake
 * client.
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

/** I/O seams for {@link runTeam}, injectable so the orchestration (parse-error exit, gateway-down
 *  exit, connect → dispatch → disconnect) is unit-testable; {@link runTeam} wires the real ones. */
export interface RunTeamIo {
  readGatewayState: () => Promise<GatewayStateFile | undefined>;
  makeClient: (socketPath: string) => TeamClient;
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
    process.stderr.write(`${gatewayNotRunningMessage(getCliPlatformPaths().demo === true)}\n`);
    return io.exit(1);
  }
  const client = io.makeClient(state.socketPath);
  await client.connect();
  await dispatchTeamCommand(client, cmd, runConsentListener);
}

const REAL_TEAM_IO: RunTeamIo = {
  readGatewayState: () => readGatewayState(getCliPlatformPaths()),
  makeClient: (socketPath) => new ProvingIpcClient(socketPath),
  exit: (code) => process.exit(code),
};

export async function runTeam(argv: string[]): Promise<void> {
  await runTeamWithIo(argv, REAL_TEAM_IO);
}
