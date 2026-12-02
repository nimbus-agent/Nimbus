// Phase 8 S5a-1: `nimbus connector auth cloud_carbon_footprint --api-base <url>`. CCF has no auth, so the address of
// the owner's CCF API is the only value. The gateway checks it (https, or http only to this machine) and probes it.
import { stripTrailingSlashes } from "../../lib/strip-trailing-slashes.ts";
import { type ConnectorAuthParams, firstEnvTrimmed } from "./auth-env.ts";

export function applyCcfConnectorAuth(p: ConnectorAuthParams, apiBase: string | undefined): void {
  const base = apiBase?.trim() || firstEnvTrimmed(["NIMBUS_CCF_URL"]);
  if (base === "") {
    throw new Error(
      "Cloud Carbon Footprint requires its API address: nimbus connector auth cloud_carbon_footprint --api-base https://ccf.example/ (or env NIMBUS_CCF_URL)",
    );
  }
  p.apiBaseUrl = stripTrailingSlashes(base);
}
