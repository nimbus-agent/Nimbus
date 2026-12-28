/** The browser (OAuth PKCE) arm of `connector.auth`: per-provider client settings and the token exchange. */

import {
  CANVA_OAUTH_CLIENT_ID_HELP,
  CANVA_OAUTH_CLIENT_SECRET_HELP,
  FIGMA_OAUTH_CLIENT_ID_HELP,
  FIGMA_OAUTH_CLIENT_SECRET_HELP,
  GOOGLE_OAUTH_CLIENT_ID_HELP,
  HUBSPOT_OAUTH_CLIENT_ID_HELP,
  HUBSPOT_OAUTH_CLIENT_SECRET_HELP,
  MENDELEY_OAUTH_CLIENT_ID_HELP,
  MENDELEY_OAUTH_CLIENT_SECRET_HELP,
  MICROSOFT_OAUTH_CLIENT_ID_HELP,
  MIRO_OAUTH_CLIENT_ID_HELP,
  MIRO_OAUTH_CLIENT_SECRET_HELP,
  NOTION_OAUTH_CLIENT_ID_HELP,
  NOTION_OAUTH_CLIENT_SECRET_HELP,
  SALESFORCE_OAUTH_CLIENT_ID_HELP,
  SALESFORCE_OAUTH_CLIENT_SECRET_HELP,
  SLACK_OAUTH_CLIENT_ID_HELP,
  WORKDAY_OAUTH_CLIENT_ID_HELP,
  WORKDAY_OAUTH_CLIENT_SECRET_HELP,
  ZOOM_OAUTH_CLIENT_ID_HELP,
  ZOOM_OAUTH_CLIENT_SECRET_HELP,
} from "../../../auth/oauth-env-help-messages.ts";
import { OAUTH_PROVIDERS } from "../../../auth/oauth-registry.ts";
import type { PKCEOptions, PKCEResult } from "../../../auth/pkce.ts";
import { CONNECTOR_CATALOG_META } from "../../../catalog/connector-catalog-meta.ts";
import { Config } from "../../../config.ts";
import {
  type ConnectorOAuthProfile,
  type ConnectorServiceId,
  defaultSyncIntervalMsForService,
  oauthProfileForService,
} from "../../../connectors/connector-catalog.ts";
import {
  type MicrosoftConnectorServiceId,
  scopesCover,
} from "../../../connectors/oauth-service-sign-in.ts";
import type { LocalIndex } from "../../../index/local-index.ts";
import type { NimbusVault } from "../../../vault/nimbus-vault.ts";
import { ConnectorRpcError } from "../../connector-rpc-shared.ts";
import type { ConnectorRpcHit, OAuthClientConfig, OAuthClientConfigResolver } from "../context.ts";
import {
  copySharedMicrosoftSignIns,
  dropUnreadableSharedMicrosoftKey,
  mirrorSharedOAuthToken,
  ownOnlyOAuthSaveKey,
} from "../oauth-token-keys.ts";

function oauthScopesFromConnectorRequest(
  rec: Record<string, unknown> | undefined,
  defaultScopes: readonly string[],
): string[] {
  const scopeParam = rec?.["scopes"];
  if (!Array.isArray(scopeParam)) {
    return [...defaultScopes];
  }
  const next: string[] = [];
  for (const s of scopeParam) {
    if (typeof s === "string" && s.trim() !== "") {
      next.push(s.trim());
    }
  }
  return next.length > 0 ? next : [...defaultScopes];
}

function oauthRedirectPortFromRec(rec: Record<string, unknown> | undefined): number | undefined {
  const portRaw = rec?.["port"];
  if (
    typeof portRaw === "number" &&
    Number.isInteger(portRaw) &&
    portRaw > 0 &&
    portRaw <= 65_535
  ) {
    return portRaw;
  }
  return undefined;
}

/**
 * The `Config`-backed resolver: one arm per OAuth provider.
 *
 * Exported so the per-provider arms can be asserted directly. Reaching them through
 * `handleConnectorAuth` instead means relying on every client id being empty, which is
 * a property of the developer's environment rather than of this switch — and when it
 * does not hold, the call falls through into a real PKCE round-trip (issue #812).
 */
export function oauthClientConfigForProvider(profile: ConnectorOAuthProfile): OAuthClientConfig {
  switch (profile.provider) {
    case "google":
      return {
        clientId: Config.oauthGoogleClientId,
        emptyClientIdMessage: GOOGLE_OAUTH_CLIENT_ID_HELP,
        ...(Config.oauthGoogleClientSecret === ""
          ? {}
          : { clientSecret: Config.oauthGoogleClientSecret }),
      };
    case "microsoft":
      return {
        clientId: Config.oauthMicrosoftClientId,
        emptyClientIdMessage: MICROSOFT_OAUTH_CLIENT_ID_HELP,
      };
    case "slack":
      return {
        clientId: Config.oauthSlackClientId,
        emptyClientIdMessage: SLACK_OAUTH_CLIENT_ID_HELP,
      };
    case "notion":
      return {
        clientId: Config.oauthNotionClientId,
        emptyClientIdMessage: NOTION_OAUTH_CLIENT_ID_HELP,
        clientSecret: Config.oauthNotionClientSecret,
        clientSecretMissingHelp: NOTION_OAUTH_CLIENT_SECRET_HELP,
      };
    case "zoom":
      return {
        clientId: Config.oauthZoomClientId,
        emptyClientIdMessage: ZOOM_OAUTH_CLIENT_ID_HELP,
        clientSecret: Config.oauthZoomClientSecret,
        clientSecretMissingHelp: ZOOM_OAUTH_CLIENT_SECRET_HELP,
      };
    case "hubspot":
      return {
        clientId: Config.oauthHubspotClientId,
        emptyClientIdMessage: HUBSPOT_OAUTH_CLIENT_ID_HELP,
        clientSecret: Config.oauthHubspotClientSecret,
        clientSecretMissingHelp: HUBSPOT_OAUTH_CLIENT_SECRET_HELP,
      };
    case "miro":
      return {
        clientId: Config.oauthMiroClientId,
        emptyClientIdMessage: MIRO_OAUTH_CLIENT_ID_HELP,
        clientSecret: Config.oauthMiroClientSecret,
        clientSecretMissingHelp: MIRO_OAUTH_CLIENT_SECRET_HELP,
      };
    case "canva":
      return {
        clientId: Config.oauthCanvaClientId,
        emptyClientIdMessage: CANVA_OAUTH_CLIENT_ID_HELP,
        clientSecret: Config.oauthCanvaClientSecret,
        clientSecretMissingHelp: CANVA_OAUTH_CLIENT_SECRET_HELP,
      };
    case "figma":
      return {
        clientId: Config.oauthFigmaClientId,
        emptyClientIdMessage: FIGMA_OAUTH_CLIENT_ID_HELP,
        clientSecret: Config.oauthFigmaClientSecret,
        clientSecretMissingHelp: FIGMA_OAUTH_CLIENT_SECRET_HELP,
      };
    case "salesforce":
      return {
        clientId: Config.oauthSalesforceClientId,
        emptyClientIdMessage: SALESFORCE_OAUTH_CLIENT_ID_HELP,
        clientSecret: Config.oauthSalesforceClientSecret,
        clientSecretMissingHelp: SALESFORCE_OAUTH_CLIENT_SECRET_HELP,
      };
    case "mendeley":
      return {
        clientId: Config.oauthMendeleyClientId,
        emptyClientIdMessage: MENDELEY_OAUTH_CLIENT_ID_HELP,
        clientSecret: Config.oauthMendeleyClientSecret,
        clientSecretMissingHelp: MENDELEY_OAUTH_CLIENT_SECRET_HELP,
      };
    case "workday":
      return {
        clientId: Config.oauthWorkdayClientId,
        emptyClientIdMessage: WORKDAY_OAUTH_CLIENT_ID_HELP,
        clientSecret: Config.oauthWorkdayClientSecret,
        clientSecretMissingHelp: WORKDAY_OAUTH_CLIENT_SECRET_HELP,
      };
    default: {
      const _ex: never = profile.provider;
      throw new ConnectorRpcError(-32602, `Unsupported OAuth provider: ${_ex}`);
    }
  }
}

/**
 * Microsoft completes a sign-in also when it grants none of the permissions asked for. Such a token
 * would replace a working one and leave the connector "not configured" without a reason.
 */
function requireMicrosoftPermission(
  id: MicrosoftConnectorServiceId,
  scopes: readonly string[],
): void {
  if (scopes.length === 0 || scopesCover(id, scopes.join(" "))) return;
  const help =
    id === "teams"
      ? "Microsoft offers Teams to a work or school account only, not to a personal one."
      : "Sign in again and accept the permissions it asks for.";
  throw new ConnectorRpcError(
    -32602,
    `Microsoft signed you in, but gave no permission for ${CONNECTOR_CATALOG_META[id].displayName}, so nothing was saved. ${help}`,
  );
}

export async function connectorAuthOAuthPkce(
  id: ConnectorServiceId,
  rec: Record<string, unknown> | undefined,
  vault: NimbusVault,
  localIndex: LocalIndex,
  openUrl: (url: string) => Promise<void>,
  // Required, not defaulted. `handleConnectorAuth` is the only caller and already resolves the
  // fallback; a default here would duplicate that and be permanently unreachable — dead code
  // that reads like a safety net.
  resolveClientConfig: OAuthClientConfigResolver,
  // Required for the same reason: `handleConnectorAuth` resolves `ctx.runPkceFlow ?? runPKCEFlow`.
  runPkceFlow: (options: PKCEOptions) => Promise<PKCEResult>,
): Promise<ConnectorRpcHit> {
  const profile = oauthProfileForService(id);
  const config = resolveClientConfig(profile);
  if (config.clientId === "") {
    throw new ConnectorRpcError(-32602, config.emptyClientIdMessage);
  }
  if (
    OAUTH_PROVIDERS[profile.provider].clientSecret === "required" &&
    (config.clientSecret === undefined || config.clientSecret === "")
  ) {
    throw new ConnectorRpcError(
      -32602,
      config.clientSecretMissingHelp ?? `Missing OAuth client secret for ${profile.provider}`,
    );
  }
  const scopes = oauthScopesFromConnectorRequest(rec, profile.defaultScopes);
  const redirectPort = oauthRedirectPortFromRec(rec);

  const pkceBase: PKCEOptions = {
    clientId: config.clientId,
    scopes,
    provider: profile.provider,
    vault,
    openUrl,
  };
  const merged: PKCEOptions =
    config.clientSecret !== undefined && config.clientSecret !== ""
      ? { ...pkceBase, oauthClientSecret: config.clientSecret }
      : pkceBase;
  const withPort: PKCEOptions = redirectPort === undefined ? merged : { ...merged, redirectPort };
  // Google Calendar and Microsoft save straight to their own key; the shared key is not written.
  const ownKey = ownOnlyOAuthSaveKey(id, profile.provider);
  const keyed = ownKey === undefined ? withPort : { ...withPort, vaultKey: ownKey };
  // Only once the provider has issued the token: a cancelled consent changes nothing.
  const pkceFlowInput: PKCEOptions =
    profile.provider === "microsoft"
      ? {
          ...keyed,
          beforeSave: async (tokens) => {
            requireMicrosoftPermission(id as MicrosoftConnectorServiceId, tokens.scopes);
            await copySharedMicrosoftSignIns(vault, id);
          },
        }
      : keyed;
  const tokens = await runPkceFlow(pkceFlowInput);
  if (ownKey === undefined) await mirrorSharedOAuthToken(vault, id, profile.provider);
  if (profile.provider === "microsoft") await dropUnreadableSharedMicrosoftKey(vault);

  const interval = defaultSyncIntervalMsForService(id);
  localIndex.ensureConnectorSchedulerRegistration(id, interval, Date.now());

  // A completed PKCE exchange IS provider confirmation — the provider issued the
  // token in response to the browser consent it just granted. Reporting `null`
  // here (the `authSuccess` default for a connector with no cheap identity-probe)
  // would under-claim what actually happened, the same defect mirrored: the CLI's
  // `else` branch says "nothing was checked", which is false for OAuth.
  return {
    kind: "hit",
    value: {
      ok: true,
      serviceId: id,
      scopesGranted: tokens.scopes,
      verified: "verified" as const,
    },
  };
}
