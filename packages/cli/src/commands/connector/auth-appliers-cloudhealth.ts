// `nimbus connector auth cloudhealth --token <api_key>` (Phase 8 S5a-4): the CloudHealth API key, sent to the
// gateway, which probes it before storing it in the Vault.
import { type ConnectorAuthParams, firstEnvTrimmed } from "./auth-env.ts";

export function applyCloudhealthConnectorAuth(
  p: ConnectorAuthParams,
  token: string | undefined,
): void {
  const tok = token?.trim() || firstEnvTrimmed(["NIMBUS_CLOUDHEALTH_API_KEY"]);
  if (tok === "") {
    throw new Error(
      "CloudHealth requires an API key: nimbus connector auth cloudhealth --token <api_key>  (or set NIMBUS_CLOUDHEALTH_API_KEY)",
    );
  }
  p.personalAccessToken = tok;
}
