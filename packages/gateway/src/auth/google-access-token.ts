import { Config } from "../config.ts";
import {
  LIVE_GOOGLE_OAUTH_VAULT_KEYS,
  perServiceOAuthVaultKey,
} from "../connectors/connector-vault.ts";
import { GOOGLE_OWN_KEY_ONLY_SERVICES } from "../connectors/google-oauth-scopes.ts";
import { payloadCovers } from "../connectors/oauth-service-sign-in.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { GOOGLE_OAUTH_PARSE_ERRORS } from "./google-oauth-parse-errors.ts";
import { GOOGLE_OAUTH_CLIENT_ID_HELP } from "./oauth-env-help-messages.ts";
import { getValidVaultOAuthAccessToken } from "./oauth-vault-tokens.ts";

export type GoogleConnectorOAuthServiceId =
  | "google_drive"
  | "gmail"
  | "google_meet"
  | "google_calendar";

export { GOOGLE_OAUTH_PARSE_ERRORS } from "./google-oauth-parse-errors.ts";

const NOT_CONFIGURED =
  "Google OAuth not configured; run: nimbus connector auth google_drive (or gmail / google_meet / google_calendar)";

export async function anyGoogleOAuthVaultPresent(vault: NimbusVault): Promise<boolean> {
  // A retired connector's own key wakes nothing.
  for (const k of LIVE_GOOGLE_OAUTH_VAULT_KEYS) {
    const v = await vault.get(k);
    if (v !== null && v !== "") {
      return true;
    }
  }
  return false;
}

export async function resolveGoogleOAuthVaultKey(
  vault: NimbusVault,
  serviceId: GoogleConnectorOAuthServiceId,
): Promise<string | null> {
  const preferred = perServiceOAuthVaultKey(serviceId);
  if (preferred !== undefined) {
    const raw = await vault.get(preferred);
    if (raw !== null && raw !== "") {
      return preferred;
    }
  }
  if (GOOGLE_OWN_KEY_ONLY_SERVICES.has(serviceId)) {
    return null;
  }
  // The shared key holds what the last Google consent produced: another connector's, when its scopes
  // say so. A payload that records none may serve this one.
  const shared = await vault.get("google.oauth");
  if (shared === null || shared === "" || payloadCovers(serviceId, shared) === false) return null;
  return "google.oauth";
}

export async function getValidGoogleAccessToken(
  vault: NimbusVault,
  serviceId: GoogleConnectorOAuthServiceId,
): Promise<string> {
  const vaultKey = await resolveGoogleOAuthVaultKey(vault, serviceId);
  if (vaultKey === null) {
    throw new Error(NOT_CONFIGURED);
  }
  return getValidVaultOAuthAccessToken({
    vault,
    vaultKey,
    notConfiguredError: NOT_CONFIGURED,
    parseErrors: GOOGLE_OAUTH_PARSE_ERRORS,
    getClientId: () => Config.oauthGoogleClientId,
    emptyClientIdError: GOOGLE_OAUTH_CLIENT_ID_HELP,
    provider: "google",
  });
}
