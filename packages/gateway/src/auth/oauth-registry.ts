import { validateVaultKeyOrThrow } from "../vault/key-format.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { postToken } from "./oauth-registry/token-exchange.ts";
import type { OAuthProviderDescriptor, PKCEResult, RegistryFetch } from "./oauth-registry/types.ts";
import { oauthScopesFromVaultPayload, parseStoredOAuthTokens } from "./oauth-vault-payload.ts";

export { OAUTH_PROVIDERS, standardAuthorizeParams } from "./oauth-registry/providers.ts";
export {
  buildAuthorizeUrl,
  type ExchangeArgs,
  exchangeAuthorizationCode,
} from "./oauth-registry/token-exchange.ts";
export { parseStandardTokenResponse } from "./oauth-registry/token-parsers.ts";
export type {
  AuthorizeArgs,
  OAuthProvider,
  OAuthProviderDescriptor,
  PKCEResult,
  RegistryFetch,
} from "./oauth-registry/types.ts";

async function persistTokens(vault: NimbusVault, vaultKey: string, r: PKCEResult): Promise<void> {
  validateVaultKeyOrThrow(vaultKey);
  await vault.set(
    vaultKey,
    JSON.stringify({
      accessToken: r.accessToken,
      refreshToken: r.refreshToken,
      expiresAt: r.expiresAt,
      scopes: r.scopes,
      // Conditional spread: only providers that discovered a per-tenant host
      // (Salesforce) carry `instanceUrl`. Every other provider's persisted
      // payload stays byte-identical to before this field existed.
      ...(r.instanceUrl !== undefined && r.instanceUrl !== ""
        ? { instanceUrl: r.instanceUrl }
        : {}),
    }),
  );
}

export interface RefreshArgs {
  descriptor: OAuthProviderDescriptor;
  refreshToken: string;
  clientId: string;
  vault: NimbusVault;
  clientSecret?: string;
  fetchFn?: RegistryFetch;
  persistVaultKey?: string;
  /** The stored payload being refreshed: the result is saved only while the key still holds it. */
  replaces?: string;
}

function recordedScopes(payload: string | undefined): string[] {
  return oauthScopesFromVaultPayload(payload ?? null)?.split(" ") ?? [];
}

export async function refreshViaRegistry(a: RefreshArgs): Promise<PKCEResult> {
  const fetchFn: RegistryFetch = a.fetchFn ?? ((i, init) => globalThis.fetch(i, init));
  const partial = await postToken({
    descriptor: a.descriptor,
    fetchFn,
    clientId: a.clientId,
    ...(a.clientSecret !== undefined && { clientSecret: a.clientSecret }),
    grant: { grant_type: "refresh_token", refresh_token: a.refreshToken },
    requestedScopes: [],
  });
  const result: PKCEResult = {
    ...partial,
    refreshToken: partial.refreshToken === "" ? a.refreshToken : partial.refreshToken,
    // An answer without scopes means they are unchanged; they say which connector the token serves.
    scopes: partial.scopes.length > 0 ? partial.scopes : recordedScopes(a.replaces),
  };
  const key =
    a.persistVaultKey !== undefined && a.persistVaultKey.trim() !== ""
      ? a.persistVaultKey.trim()
      : a.descriptor.vaultKey;
  // A sign-out or a new sign-in during the request changed the key: saving now would undo it.
  if (a.replaces === undefined || (await a.vault.get(key)) === a.replaces) {
    await persistTokens(a.vault, key, result);
  }
  return result;
}

const REFRESH_MARGIN_MS = 120_000;
const inFlightRefresh = new Map<string, Promise<string>>();

export interface GetValidArgs {
  descriptor: OAuthProviderDescriptor;
  vault: NimbusVault;
  clientId: string;
  clientSecret?: string;
  vaultKey?: string;
  notConfiguredError?: string;
  parseErrors?: Parameters<typeof parseStoredOAuthTokens>[1];
  emptyClientIdError?: string;
  fetchFn?: RegistryFetch;
}

export async function getValidVaultAccessToken(a: GetValidArgs): Promise<string> {
  const vaultKey = a.vaultKey ?? a.descriptor.vaultKey;
  const raw = await a.vault.get(vaultKey);
  if (raw === null || raw === "") {
    throw new Error(a.notConfiguredError ?? `${a.descriptor.id} OAuth not configured`);
  }
  const parseErrors = a.parseErrors ?? {
    invalidJson: `Invalid ${vaultKey} vault payload`,
    invalidPayload: `Invalid ${vaultKey} vault payload`,
    missingAccess: `Missing ${a.descriptor.id} access token`,
    missingRefresh: `Missing ${a.descriptor.id} refresh token`,
    missingExpiry: "Missing token expiry",
  };
  const parsed = parseStoredOAuthTokens(raw, parseErrors);
  if (parsed.expiresAt > Date.now() + REFRESH_MARGIN_MS) {
    return parsed.accessToken;
  }
  if (a.clientId === "") {
    throw new Error(
      a.emptyClientIdError ?? `Missing client id for ${a.descriptor.id} token refresh`,
    );
  }
  const existing = inFlightRefresh.get(vaultKey);
  if (existing !== undefined) return existing;
  const p = (async () => {
    const next = await refreshViaRegistry({
      descriptor: a.descriptor,
      refreshToken: parsed.refreshToken,
      replaces: raw,
      clientId: a.clientId,
      vault: a.vault,
      ...(a.clientSecret !== undefined && { clientSecret: a.clientSecret }),
      ...(a.vaultKey !== undefined && { persistVaultKey: a.vaultKey }),
      ...(a.fetchFn !== undefined && { fetchFn: a.fetchFn }),
    });
    return next.accessToken;
  })().finally(() => {
    inFlightRefresh.delete(vaultKey);
  });
  inFlightRefresh.set(vaultKey, p);
  return p;
}
