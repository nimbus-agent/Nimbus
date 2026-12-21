import { isPhase3BundleService } from "../../connectors/lazy-mesh/mesh.ts";
import { handleConnectorAuth } from "./auth.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "./context.ts";

/**
 * `connector.auth`, then — when it succeeded for a service inside the phase 3 bundle — retire the
 * bundle, so the next use rebuilds it from the Vault. The bundle reads which services it holds and
 * their credentials at spawn only, so without this `nimbus connector auth iac --enable` (or a new
 * token for any bundle service) took effect only after a gateway restart. A refused call changed
 * nothing and stops nothing.
 */
export async function authenticateConnector(
  ctx: ConnectorRpcHandlerContext,
): Promise<ConnectorRpcHit> {
  const hit = await handleConnectorAuth(ctx);
  const service = ctx.rec?.["service"];
  if (typeof service === "string" && isPhase3BundleService(service)) {
    ctx.connectorMesh?.restartPhase3Bundle();
  }
  return hit;
}
