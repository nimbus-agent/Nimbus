/** The one table of OAuth providers: endpoints, how the client authenticates, and each authorize query. */

import {
  parseNotionTokenResponse,
  parseSalesforceTokenResponse,
  parseSlackTokenResponse,
  parseStandardTokenResponse,
} from "./token-parsers.ts";
import type { AuthorizeArgs, OAuthProvider, OAuthProviderDescriptor } from "./types.ts";

/** Common `response_type=code` authorize params shared by every standard OAuth provider. */
export function standardAuthorizeParams(a: AuthorizeArgs): Record<string, string> {
  return {
    client_id: a.clientId,
    redirect_uri: a.redirectUri,
    response_type: "code",
    scope: a.scopes.join(" "),
    state: a.state,
  };
}

/** {@link standardAuthorizeParams} plus the PKCE S256 challenge when one was generated. */
function pkceAuthorizeParams(a: AuthorizeArgs): Record<string, string> {
  return {
    ...standardAuthorizeParams(a),
    ...(a.codeChallenge === undefined
      ? {}
      : { code_challenge: a.codeChallenge, code_challenge_method: "S256" }),
  };
}

export const OAUTH_PROVIDERS: Record<OAuthProvider, OAuthProviderDescriptor> = {
  google: {
    id: "google",
    vaultKey: "google.oauth",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    usesPkce: true,
    clientSecret: "optional",
    secretPlacement: "body",
    bodyFormat: "form",
    mirrorPerService: true,
    offlineAccess: { revokeUrl: "https://myaccount.google.com/linkedapps?filters=3" },
    buildAuthorizeParams: (a) => ({
      ...pkceAuthorizeParams(a),
      access_type: "offline",
      prompt: "consent",
    }),
    parseTokenResponse: parseStandardTokenResponse,
  },
  microsoft: {
    id: "microsoft",
    vaultKey: "microsoft.oauth",
    authorizeUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    usesPkce: true,
    clientSecret: "none",
    secretPlacement: "body",
    bodyFormat: "form",
    mirrorPerService: true,
    buildAuthorizeParams: pkceAuthorizeParams,
    parseTokenResponse: parseStandardTokenResponse,
  },
  slack: {
    id: "slack",
    vaultKey: "slack.oauth",
    authorizeUrl: "https://slack.com/oauth/v2/authorize",
    tokenUrl: "https://slack.com/api/oauth.v2.access",
    usesPkce: true,
    clientSecret: "none",
    secretPlacement: "body",
    bodyFormat: "form",
    mirrorPerService: false,
    buildAuthorizeParams: (a) => ({
      client_id: a.clientId,
      user_scope: a.scopes.join(","),
      redirect_uri: a.redirectUri,
      state: a.state,
      scope: "",
      ...(a.codeChallenge === undefined
        ? {}
        : { code_challenge: a.codeChallenge, code_challenge_method: "S256" }),
    }),
    parseTokenResponse: parseSlackTokenResponse,
    isTokenSuccess: (json) =>
      json !== null && typeof json === "object" && (json as { ok?: unknown }).ok === true,
  },
  notion: {
    id: "notion",
    vaultKey: "notion.oauth",
    authorizeUrl: "https://api.notion.com/v1/oauth/authorize",
    tokenUrl: "https://api.notion.com/v1/oauth/token",
    usesPkce: false,
    clientSecret: "required",
    secretPlacement: "basic_header",
    bodyFormat: "json",
    tokenHeaders: { "Notion-Version": "2022-06-28" },
    mirrorPerService: false,
    buildAuthorizeParams: (a) => ({
      client_id: a.clientId,
      redirect_uri: a.redirectUri,
      response_type: "code",
      owner: "user",
      state: a.state,
    }),
    parseTokenResponse: parseNotionTokenResponse,
  },
  zoom: {
    id: "zoom",
    vaultKey: "zoom.oauth",
    authorizeUrl: "https://zoom.us/oauth/authorize",
    tokenUrl: "https://zoom.us/oauth/token",
    usesPkce: true,
    clientSecret: "required",
    secretPlacement: "basic_header",
    bodyFormat: "form",
    mirrorPerService: false,
    buildAuthorizeParams: pkceAuthorizeParams,
    parseTokenResponse: parseStandardTokenResponse,
  },
  hubspot: {
    id: "hubspot",
    vaultKey: "hubspot.oauth",
    authorizeUrl: "https://app.hubspot.com/oauth/authorize",
    tokenUrl: "https://api.hubapi.com/oauth/v1/token",
    // HubSpot uses the standard authorization-code flow (NOT PKCE) with the
    // client_id + client_secret form-encoded into the token-exchange BODY.
    usesPkce: false,
    clientSecret: "required",
    secretPlacement: "body",
    bodyFormat: "form",
    mirrorPerService: false,
    buildAuthorizeParams: standardAuthorizeParams,
    parseTokenResponse: parseStandardTokenResponse,
  },
  miro: {
    id: "miro",
    vaultKey: "miro.oauth",
    authorizeUrl: "https://miro.com/oauth/authorize",
    tokenUrl: "https://api.miro.com/v1/oauth/token",
    // Miro uses the standard authorization-code flow (NOT PKCE) with the
    // client_id + client_secret form-encoded into the token-exchange BODY.
    usesPkce: false,
    clientSecret: "required",
    secretPlacement: "body",
    bodyFormat: "form",
    mirrorPerService: false,
    buildAuthorizeParams: standardAuthorizeParams,
    parseTokenResponse: parseStandardTokenResponse,
  },
  canva: {
    id: "canva",
    vaultKey: "canva.oauth",
    authorizeUrl: "https://www.canva.com/api/oauth/authorize",
    tokenUrl: "https://api.canva.com/rest/v1/oauth/token",
    // Canva uses the authorization-code flow WITH PKCE; the token endpoint
    // authenticates the client via HTTP Basic auth (base64(client_id:client_secret))
    // alongside the PKCE code_verifier. Same descriptor shape as Zoom.
    usesPkce: true,
    clientSecret: "required",
    secretPlacement: "basic_header",
    bodyFormat: "form",
    mirrorPerService: false,
    buildAuthorizeParams: pkceAuthorizeParams,
    parseTokenResponse: parseStandardTokenResponse,
  },
  figma: {
    id: "figma",
    vaultKey: "figma.oauth",
    authorizeUrl: "https://www.figma.com/oauth",
    tokenUrl: "https://api.figma.com/v1/oauth/token",
    // Figma uses the standard authorization-code flow (NOT PKCE) with the
    // client_id + client_secret form-encoded into the token-exchange BODY.
    // Same descriptor shape as Miro/HubSpot.
    usesPkce: false,
    clientSecret: "required",
    secretPlacement: "body",
    bodyFormat: "form",
    mirrorPerService: false,
    buildAuthorizeParams: standardAuthorizeParams,
    parseTokenResponse: parseStandardTokenResponse,
  },
  salesforce: {
    id: "salesforce",
    vaultKey: "salesforce.oauth",
    authorizeUrl: "https://login.salesforce.com/services/oauth2/authorize",
    tokenUrl: "https://login.salesforce.com/services/oauth2/token",
    // Salesforce uses the authorization-code flow WITH PKCE; the token endpoint
    // takes the client_id + client_secret form-encoded in the request BODY.
    // The token response returns a per-tenant `instance_url` (captured into the
    // stored blob) and notably OMITS `expires_in` (see parseSalesforceTokenResponse).
    usesPkce: true,
    clientSecret: "required",
    secretPlacement: "body",
    bodyFormat: "form",
    mirrorPerService: false,
    buildAuthorizeParams: pkceAuthorizeParams,
    parseTokenResponse: parseSalesforceTokenResponse,
  },
  mendeley: {
    id: "mendeley",
    vaultKey: "mendeley.oauth",
    authorizeUrl: "https://api.mendeley.com/oauth/authorize",
    tokenUrl: "https://api.mendeley.com/oauth/token",
    usesPkce: false,
    clientSecret: "required",
    secretPlacement: "basic_header",
    bodyFormat: "form",
    mirrorPerService: false,
    buildAuthorizeParams: standardAuthorizeParams,
    parseTokenResponse: parseStandardTokenResponse,
  },
  workday: {
    id: "workday",
    vaultKey: "workday.oauth",
    // Placeholder URLs — Workday endpoints are tenant-specific; the real
    // descriptor is built per-request by makeWorkdayDescriptor / resolveOAuthDescriptor.
    authorizeUrl: "https://workday.invalid/ccx/oauth2/authorize",
    tokenUrl: "https://workday.invalid/ccx/oauth2/token",
    usesPkce: false,
    clientSecret: "required",
    secretPlacement: "body",
    bodyFormat: "form",
    mirrorPerService: false,
    buildAuthorizeParams: standardAuthorizeParams,
    parseTokenResponse: parseStandardTokenResponse,
  },
};
