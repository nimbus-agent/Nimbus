// `nimbus connector auth flexera --token <refresh_token> --org-id <id> [--region us|eu|au]` (Phase 8 S5a-4b): the
// Flexera One refresh token, org id and region, sent to the gateway, which checks them, probes Flexera and stores
// them in the Vault. The token is never printed.
import { type ConnectorAuthParams, firstEnvTrimmed } from "./auth-env.ts";

const USAGE =
  "nimbus connector auth flexera --token <refresh_token> --org-id <id> [--region us|eu|au]  (or set NIMBUS_FLEXERA_REFRESH_TOKEN)";

export function applyFlexeraConnectorAuth(
  p: ConnectorAuthParams,
  f: { token?: string; orgId?: string; region?: string },
): void {
  const token = f.token?.trim() || firstEnvTrimmed(["NIMBUS_FLEXERA_REFRESH_TOKEN"]);
  const orgId = f.orgId?.trim() ?? "";
  const region = f.region?.trim() ?? "";
  if (token === "") throw new Error(`Flexera requires a refresh token: ${USAGE}`);
  if (orgId === "") throw new Error(`Flexera requires --org-id <id>: ${USAGE}`);
  p.personalAccessToken = token;
  p.flexeraOrgId = orgId;
  if (region !== "") p.flexeraRegion = region;
}
