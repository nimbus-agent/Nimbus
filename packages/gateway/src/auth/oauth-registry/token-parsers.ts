/** Turning each provider's token response into tokens. No parser puts a response value into an error. */

import type { PKCEResult } from "./types.ts";

type OAuthTokenJson = {
  access_token?: unknown;
  expires_in?: unknown;
  refresh_token?: unknown;
  scope?: unknown;
};

function parseExpiresInSeconds(raw: unknown): number {
  if (typeof raw === "number") return raw;
  if (typeof raw === "string") return Number.parseInt(raw, 10);
  return Number.NaN;
}

function scopesFromTokenResponse(scopeField: string | undefined, requested: string[]): string[] {
  if (scopeField !== undefined && scopeField.trim() !== "") {
    return scopeField.split(/\s+/).filter((s) => s.length > 0);
  }
  return requested;
}

export function parseStandardTokenResponse(json: unknown, requested: string[]): PKCEResult {
  if (json === null || typeof json !== "object") {
    throw new Error("Token response was not valid JSON");
  }
  const o = json as OAuthTokenJson;
  const access = o.access_token;
  if (typeof access !== "string" || access.length === 0) {
    throw new Error("Token response missing access_token");
  }
  const expiresIn = parseExpiresInSeconds(o.expires_in);
  if (!Number.isFinite(expiresIn) || expiresIn < 0) {
    throw new Error("Token response missing expires_in");
  }
  const refresh = o.refresh_token;
  const scope = typeof o.scope === "string" ? o.scope : undefined;
  return {
    accessToken: access,
    refreshToken: typeof refresh === "string" ? refresh : "",
    expiresAt: Date.now() + Math.floor(expiresIn * 1000),
    scopes: scopesFromTokenResponse(scope, requested),
  };
}

export function parseSlackTokenResponse(json: unknown, requested: string[]): PKCEResult {
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    throw new Error("Invalid Slack OAuth response");
  }
  const au = (json as Record<string, unknown>)["authed_user"];
  if (au === null || typeof au !== "object" || Array.isArray(au)) {
    throw new Error("Slack OAuth response missing authed_user");
  }
  const user = au as Record<string, unknown>;
  const access = user["access_token"];
  if (typeof access !== "string" || access === "") {
    throw new Error("Slack user access token missing");
  }
  const refresh = user["refresh_token"];
  const refreshTok = typeof refresh === "string" && refresh !== "" ? refresh : "";
  if (refreshTok === "") {
    throw new Error(
      "Slack refresh token missing; enable token rotation on the Slack app and re-authorize",
    );
  }
  const expIn = user["expires_in"];
  let expiresSec = Number.NaN;
  if (typeof expIn === "number" && Number.isFinite(expIn)) expiresSec = expIn;
  else if (typeof expIn === "string") expiresSec = Number.parseInt(expIn, 10);
  const safeExpires = Number.isFinite(expiresSec) && expiresSec > 0 ? expiresSec : 43_200;
  const scopeStr = user["scope"];
  const scopes =
    typeof scopeStr === "string" && scopeStr.trim() !== ""
      ? scopeStr
          .split(/[,\s]+/)
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
      : requested;
  return {
    accessToken: access,
    refreshToken: refreshTok,
    expiresAt: Date.now() + Math.floor(safeExpires * 1000),
    scopes,
  };
}

export function parseNotionTokenResponse(json: unknown, requested: string[]): PKCEResult {
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    throw new Error("Notion token response invalid");
  }
  const o = json as { access_token?: unknown; refresh_token?: unknown };
  const access = o.access_token;
  if (typeof access !== "string" || access === "") {
    throw new Error("Notion token response missing access_token");
  }
  const refresh = o.refresh_token;
  const refreshStr = typeof refresh === "string" && refresh !== "" ? refresh : "";
  return {
    accessToken: access,
    refreshToken: refreshStr,
    expiresAt: Date.now() + 86_400 * 1000,
    scopes: requested,
  };
}

// Default Salesforce access-token lifetime when the token response omits
// `expires_in`. Salesforce does NOT return `expires_in`; its actual session
// timeout is org-configured and frequently short. A conservative 30-minute
// window means the registry's proactive single-flight refresh (REFRESH_MARGIN
// 120 s) renews the access token roughly every sync cycle using the long-lived
// refresh token — robust against short org session timeouts.
const SALESFORCE_DEFAULT_EXPIRY_MS = 30 * 60 * 1000;

export function parseSalesforceTokenResponse(json: unknown, requested: string[]): PKCEResult {
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    throw new Error("Salesforce token response invalid");
  }
  const o = json as Record<string, unknown>;
  const access = o["access_token"];
  if (typeof access !== "string" || access === "") {
    throw new Error("Salesforce token response missing access_token");
  }
  const refresh = o["refresh_token"];
  const refreshStr = typeof refresh === "string" ? refresh : "";
  // instance_url is the per-tenant API host (e.g. https://acme.my.salesforce.com)
  // and is REQUIRED for Salesforce — every request targets it.
  const instance = o["instance_url"];
  if (typeof instance !== "string" || instance === "") {
    throw new Error("Salesforce token response missing instance_url");
  }
  // Salesforce omits expires_in; synthesize a conservative window if absent.
  const expiresIn = parseExpiresInSeconds(o["expires_in"]);
  const expiresAt =
    Number.isFinite(expiresIn) && expiresIn > 0
      ? Date.now() + Math.floor(expiresIn * 1000)
      : Date.now() + SALESFORCE_DEFAULT_EXPIRY_MS;
  const scopeRaw = o["scope"];
  const scope = typeof scopeRaw === "string" ? scopeRaw : undefined;
  return {
    accessToken: access,
    refreshToken: refreshStr,
    expiresAt,
    scopes: scopesFromTokenResponse(scope, requested),
    instanceUrl: instance,
  };
}
