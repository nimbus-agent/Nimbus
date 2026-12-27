import { isPhase3BundleService } from "../../connectors/lazy-mesh/mesh.ts";
import { parseServiceArg } from "../connector-rpc-shared.ts";
import { handleConnectorAuth } from "./auth.ts";
import { reinstateConnectorSync } from "./companions.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "./context.ts";
import { restartSyncs, signInServices } from "./sign-in-restart.ts";

/**
 * `connector.auth`, then — when it succeeded for a service inside the phase 3 bundle — retire the
 * bundle, so the next use rebuilds it from the Vault. The bundle reads which services it holds and
 * their credentials at spawn only, so without this `nimbus connector auth iac --enable` (or a new
 * token for any bundle service) took effect only after a gateway restart. A refused call changed
 * nothing and stops nothing. A connector removed since the gateway started is put back on the sync schedule.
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
  if (isPhase3BundleService(id)) ctx.connectorMesh?.restartPhase3Bundle();
  const services = await signInServices(ctx.vault, id);
  const restarted = restartSyncs(ctx.localIndex, ctx.syncScheduler, services);
  reinstateConnectorSync(ctx.syncScheduler, id);
  if (restarted.length === 0) return hit;
  return { kind: "hit", value: { ...(hit.value as object), restarted } };
}
