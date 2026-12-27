import { parseServiceArg } from "../connector-rpc-shared.ts";
import { handleConnectorAuth } from "./auth.ts";
import { reinstateConnectorSync } from "./companions.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "./context.ts";
import { restartSyncs, retireChildrenFor, signInServices } from "./sign-in-restart.ts";

/**
 * `connector.auth`, then, when it succeeded, retire every process that read the replaced credential,
 * so the next use starts it from the Vault. A process reads its credential at spawn only, so without
 * this `nimbus connector auth iac --enable` or a new GitLab token took effect only once the process had
 * been idle long enough or the gateway restarted. A refused call changed nothing and stops nothing. A
 * connector removed since the gateway started is put back on the sync schedule.
 *
 * The connectors that were stopped or waiting for this credential run again, and the reply names them
 * in `restarted`. The order matters: the old child goes before anything can start a run, and the
 * reinstate comes last because it can start one at once, which must not be marked as using the old
 * credential.
 */
export async function authenticateConnector(
  ctx: ConnectorRpcHandlerContext,
): Promise<ConnectorRpcHit> {
  const hit = await handleConnectorAuth(ctx);
  // The service as `connector.auth` itself resolved it (`service`, else `serviceId`).
  const id = parseServiceArg(ctx.rec);
  const services = await signInServices(ctx.vault, id);
  retireChildrenFor(ctx.connectorMesh, services);
  const restarted = restartSyncs(ctx.localIndex, ctx.syncScheduler, services);
  reinstateConnectorSync(ctx.syncScheduler, id);
  if (restarted.length === 0) return hit;
  return { kind: "hit", value: { ...(hit.value as object), restarted } };
}
