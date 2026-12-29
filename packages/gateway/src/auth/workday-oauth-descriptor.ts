import { Config } from "../config.ts";
import { trimTrailingSlash } from "../string/strip-trailing-slashes.ts";
import {
  OAUTH_PROVIDERS,
  type OAuthProvider,
  type OAuthProviderDescriptor,
  parseStandardTokenResponse,
  standardAuthorizeParams,
} from "./oauth-registry.ts";

export function makeWorkdayDescriptor(args: {
  tenantHost: string;
  tenant: string;
}): OAuthProviderDescriptor {
  const host = trimTrailingSlash(args.tenantHost.trim());
  const tenant = args.tenant.trim();
  if (host === "" || tenant === "") {
    throw new Error(
      "Workday tenant not configured; set NIMBUS_WORKDAY_TENANT_HOST and NIMBUS_WORKDAY_TENANT",
    );
  }
  // Validate the host is an absolute http(s) URL up front, so a malformed value (e.g. a
  // missing scheme) fails fast here rather than producing opaque authorize/token-URL errors
  // deep in the OAuth flow.
  let parsedHost: URL;
  try {
    parsedHost = new URL(host);
  } catch {
    throw new Error(`Invalid NIMBUS_WORKDAY_TENANT_HOST (not an absolute URL): ${host}`);
  }
  if (parsedHost.protocol !== "https:" && parsedHost.protocol !== "http:") {
    throw new Error(`NIMBUS_WORKDAY_TENANT_HOST must be an http(s) URL: ${host}`);
  }
  const base = `${host}/ccx/oauth2/${encodeURIComponent(tenant)}`;
  return {
    id: "workday",
    // Reference the allow-listed literal from the OAUTH_PROVIDERS registry rather than
    // constructing a new vault-key literal here (static D11 — vault keys live in the
    // registry's allow-listed site, not in per-connector factories).
    vaultKey: OAUTH_PROVIDERS.workday.vaultKey,
    authorizeUrl: `${base}/authorize`,
    tokenUrl: `${base}/token`,
    usesPkce: false,
    clientSecret: "required",
    secretPlacement: "body",
    bodyFormat: "form",
    mirrorPerService: false,
    buildAuthorizeParams: standardAuthorizeParams,
    parseTokenResponse: parseStandardTokenResponse,
  };
}

export function resolveOAuthDescriptor(provider: OAuthProvider): OAuthProviderDescriptor {
  if (provider === "workday") {
    return makeWorkdayDescriptor({
      tenantHost: Config.workdayTenantHost,
      tenant: Config.workdayTenant,
    });
  }
  return OAUTH_PROVIDERS[provider];
}
