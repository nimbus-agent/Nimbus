/** What an OAuth provider descriptor holds, and what a token exchange yields. */

export type OAuthProvider =
  | "google"
  | "microsoft"
  | "slack"
  | "notion"
  | "zoom"
  | "hubspot"
  | "miro"
  | "canva"
  | "figma"
  | "salesforce"
  | "mendeley"
  | "workday";

export interface PKCEResult {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes: string[];
  /**
   * Per-tenant API host discovered at OAuth time (Salesforce's `instance_url`).
   * Optional and undefined for every provider with a fixed SaaS API host.
   */
  instanceUrl?: string;
}

export type RegistryFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface AuthorizeArgs {
  clientId: string;
  scopes: string[];
  redirectUri: string;
  state: string;
  codeChallenge?: string;
}

type ClientSecretMode = "none" | "optional" | "required";

export interface OAuthProviderDescriptor {
  id: OAuthProvider;
  vaultKey: string;
  authorizeUrl: string;
  tokenUrl: string;
  usesPkce: boolean;
  clientSecret: ClientSecretMode;
  secretPlacement: "body" | "basic_header";
  bodyFormat: "form" | "json";
  tokenHeaders?: Readonly<Record<string, string>>;
  mirrorPerService: boolean;
  /**
   * Set when `buildAuthorizeParams` asks the provider for offline access — i.e. this provider
   * is expected to return a `refresh_token` on the AUTHORIZATION-CODE exchange, and a stored
   * credential without one can never be refreshed.
   *
   * `revokeUrl` is where the user has to go to make the provider issue a new one. It is not
   * decoration: Google re-issues a refresh token only after the prior grant is revoked, so
   * "run `nimbus connector auth` again" — the obvious instruction — is precisely the one that
   * does not work, and the user in the F10 report re-authed repeatedly to no effect.
   *
   * A provider that never requests offline access leaves this unset; requiring a refresh token
   * of it would invent a failure. `offline-refresh-token.test.ts` derives the expected value
   * from `buildAuthorizeParams` so the two cannot drift.
   */
  offlineAccess?: { readonly revokeUrl: string };
  buildAuthorizeParams(a: AuthorizeArgs): Record<string, string>;
  parseTokenResponse(json: unknown, requestedScopes: string[]): PKCEResult;
  isTokenSuccess?(json: unknown, httpOk: boolean): boolean;
}
