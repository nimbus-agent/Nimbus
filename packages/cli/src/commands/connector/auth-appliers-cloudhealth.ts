// `nimbus connector auth <service> --token <api_key>` for a gateway-only connector whose whole credential is one API
// key (CloudHealth, Phase 8 S5a-4; Climatiq, S5a-2): the key is sent to the gateway, which probes it before storing it
// in the Vault.
import { type ConnectorAuthParams, firstEnvTrimmed } from "./auth-env.ts";

/** The key from `--token`, else the first non-blank of `envKeys`; refuses with the fix when there is none. */
export function applySingleKeyConnectorAuth(
  p: ConnectorAuthParams,
  token: string | undefined,
  spec: { readonly service: string; readonly label: string; readonly env: string },
): void {
  const tok = token?.trim() || firstEnvTrimmed([spec.env]);
  if (tok === "") {
    throw new Error(
      `${spec.label} requires an API key: nimbus connector auth ${spec.service} --token <api_key>  (or set ${spec.env})`,
    );
  }
  p.personalAccessToken = tok;
}

export function applyCloudhealthConnectorAuth(
  p: ConnectorAuthParams,
  token: string | undefined,
): void {
  applySingleKeyConnectorAuth(p, token, {
    service: "cloudhealth",
    label: "CloudHealth",
    env: "NIMBUS_CLOUDHEALTH_API_KEY",
  });
}
