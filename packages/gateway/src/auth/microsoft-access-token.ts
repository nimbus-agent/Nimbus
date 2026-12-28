import {
  type MicrosoftConnectorServiceId,
  resolveMicrosoftKey,
} from "../connectors/oauth-service-sign-in.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import {
  getValidVaultOAuthAccessToken,
  microsoftNotConfiguredError,
  microsoftOAuthAccessFromConfig,
} from "./oauth-vault-tokens.ts";

export async function getValidMicrosoftAccessToken(
  vault: NimbusVault,
  service: MicrosoftConnectorServiceId,
): Promise<string> {
  const key = await resolveMicrosoftKey(vault, service);
  if (key === null) throw new Error(microsoftNotConfiguredError(service));
  return getValidVaultOAuthAccessToken({ vault, ...microsoftOAuthAccessFromConfig(service, key) });
}
