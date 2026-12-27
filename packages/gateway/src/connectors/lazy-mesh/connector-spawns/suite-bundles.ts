// The Google and Microsoft bundles: several connectors in one slot, each behind that vendor's OAuth sign-in.

import {
  type GoogleConnectorOAuthServiceId,
  getValidGoogleAccessToken,
  resolveGoogleOAuthVaultKey,
} from "../../../auth/google-access-token.ts";
// Deliberately NOT re-exported through `google-access-token.ts`: keep the classifier's SSoT
// import independent of the token functions, which tests replace through `GoogleTokenDeps`.
import { GOOGLE_OAUTH_PARSE_ERRORS } from "../../../auth/google-oauth-parse-errors.ts";
import { getValidMicrosoftAccessToken } from "../../../auth/microsoft-access-token.ts";
import {
  GOOGLE_OAUTH_CLIENT_ID_HELP,
  MICROSOFT_OAUTH_CLIENT_ID_HELP,
} from "../../../auth/oauth-env-help-messages.ts";
import {
  microsoftOAuthAccessFromConfig,
  readGoogleOAuthScopesForSpawnEnv,
  readMicrosoftOAuthScopesForOutlookEnv,
} from "../../../auth/oauth-vault-tokens.ts";
import { extensionProcessEnv } from "../../../extensions/spawn-env.ts";
import { inOrder } from "../../../util/in-order.ts";
import { transitionHealth } from "../../health.ts";
import {
  type MicrosoftConnectorServiceId,
  resolveMicrosoftKey,
} from "../../oauth-service-sign-in.ts";
import { manifestForFirstParty } from "../first-party-manifests.ts";
import { connectorSpawn, LAZY_MESH } from "../keys.ts";
import type { MeshSpawnContext, ServerSpec } from "../slot.ts";
import { wrapServerSpec } from "../wrap-server-spec.ts";
import { claimSlot, occupySlot } from "./slot-occupy.ts";

function wrap(spec: ServerSpec, serviceId: string, ctx: MeshSpawnContext): ServerSpec {
  return wrapServerSpec(spec, manifestForFirstParty(serviceId), ctx.sandboxCwd);
}

/**
 * The four services that share the Google mesh slot, and the connector each one spawns.
 *
 * One map rather than an `ids` array plus a four-branch `if/else` chain: the chain repeated the
 * same five lines per service and made the loop body long enough that the unguarded token
 * `await` at the top of it did not look like shared fate. It is a `Record` keyed by
 * `GoogleConnectorOAuthServiceId`, so adding a fifth Google connector is a compile error here
 * rather than a service silently missing from the bundle.
 */
const GOOGLE_BUNDLE_SPAWNS: Readonly<Record<GoogleConnectorOAuthServiceId, string>> = {
  google_drive: "google-drive",
  gmail: "gmail",
  google_meet: "google-meet",
  google_calendar: "google-calendar",
};

const GOOGLE_BUNDLE_IDS = Object.keys(GOOGLE_BUNDLE_SPAWNS) as GoogleConnectorOAuthServiceId[];

/**
 * A FIXED classification of why a stored credential could not produce a token — never the
 * error text itself. A client id that is not set is told apart: no provider was asked then, and a
 * new sign-in would fail too.
 *
 * `postToken` builds its message from `tokenErrorSummary`, which reads `error` and
 * `error_description` straight out of the provider's JSON response. That is remote-controlled
 * text, and non-negotiable 3 says credentials never reach logs; echoing an arbitrary provider
 * string into both a log line and `sync_state.last_error` is the wrong side of that line even
 * when the string is usually harmless. CodeQL flagged the same path (`js/clear-text-logging`).
 *
 * Nothing diagnostic is lost. The connector that OWNS the credential still runs its own sync,
 * still calls `getValidGoogleAccessToken` for itself, and still records the full provider
 * message through `syncFailureUserMessage` — which is precisely the attribution F11 exists to
 * restore. This line only has to say which connector was skipped and roughly why.
 */
function classifyCredentialFailure(
  err: unknown,
  parseErrors: readonly string[],
  clientId: { readonly help: string; readonly variable: string },
): string {
  const message = err instanceof Error ? err.message : "";
  if (message === clientId.help) {
    return `the access token could not be renewed: ${clientId.variable} is not set for the gateway`;
  }
  return parseErrors.includes(message)
    ? "the stored credential could not be read (re-run: nimbus connector auth)"
    : "the provider would not exchange the stored refresh token (re-run: nimbus connector auth)";
}

/**
 * Report a Google credential that is present but cannot produce an access token.
 *
 * Attribution is the point. The failure used to surface from whichever connector's `sync()`
 * happened to boot the mesh — in practice `gmail`, the one Google connector whose credential
 * was fine — so `sync_state.last_error` and `connector_health_history` both named the wrong
 * service and re-authing it changed nothing. Naming `id` here puts the error on the connector
 * that actually owns the credential. Mirrors `recordUserMcpRowFailure` in `user-mcp.ts`.
 */
function recordGoogleCredentialFailure(
  ctx: MeshSpawnContext,
  id: GoogleConnectorOAuthServiceId,
  err: unknown,
): void {
  const reason = classifyCredentialFailure(err, Object.values(GOOGLE_OAUTH_PARSE_ERRORS), {
    help: GOOGLE_OAUTH_CLIENT_ID_HELP,
    variable: "NIMBUS_OAUTH_GOOGLE_CLIENT_ID",
  });
  ctx.logger?.warn(
    { serviceId: id, reason },
    "google credential unusable — skipping this connector, others in the bundle still start",
  );
  if (ctx.healthDb !== undefined) {
    transitionHealth(ctx.healthDb, id, { type: "persistent_error", error: reason });
  }
}

/**
 * The Google token functions the bundle spawn calls. Injectable so a test supplies fakes without
 * `mock.module` (which leaks across files under `--no-isolate`); production uses the real ones.
 */
export type GoogleTokenDeps = {
  readonly resolveGoogleOAuthVaultKey: typeof resolveGoogleOAuthVaultKey;
  readonly getValidGoogleAccessToken: typeof getValidGoogleAccessToken;
};

const REAL_GOOGLE_TOKEN_DEPS: GoogleTokenDeps = {
  resolveGoogleOAuthVaultKey,
  getValidGoogleAccessToken,
};

/**
 * Starts Google Drive / Gmail / Meet / Calendar MCP subprocesses for which a vault
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * token exists (per-service keys or legacy `google.oauth`). Each server gets its own access token.
 *
 * Returns the service ids actually registered, sorted. Every production caller ignores it; it
 * exists because WHICH connectors survived a bad credential is now the interesting fact about
 * this function, and the alternative — reading `MCPClient`'s `serverConfigs` from a test — broke
 * the moment another file in the same run `mock.module`d `@mastra/mcp` away. An observation that
 * depends on a third-party internal is one someone else's mock can silently delete.
 */
export async function ensureGoogleDriveMcp(
  ctx: MeshSpawnContext,
  googleToken: GoogleTokenDeps = REAL_GOOGLE_TOKEN_DEPS,
): Promise<readonly string[]> {
  const claim = claimSlot(ctx, LAZY_MESH.googleBundle);
  if (claim === undefined) return [];
  const googleServers: Record<string, ServerSpec> = {};
  // One service at a time, deliberately. A Vault read that throws (it sits outside the try below)
  // aborts the bundle before any later service's token refresh — a token-endpoint POST — starts,
  // and a credential that cannot produce a token records its warning and health transition in
  // bundle order. `Promise.all` would start every refresh and record those failures in completion
  // order.
  for (const id of GOOGLE_BUNDLE_IDS) {
    const resolved = await googleToken.resolveGoogleOAuthVaultKey(ctx.vault, id); // NOSONAR S9382: a throwing Vault read aborts the bundle before any later service's token refresh starts
    if (resolved === null) {
      continue;
    }
    let token: string;
    try {
      token = await googleToken.getValidGoogleAccessToken(ctx.vault, id); // NOSONAR S9382: a failed refresh records this service's warning and health transition (history row + connector.healthChanged) in bundle order, not completion order
    } catch (err) {
      // A present-but-unusable credential is treated exactly like an absent one: skip this
      // service, keep the others. Unguarded, this `await` aborted the whole bundle — and
      // `google_drive` is first — so ONE stale refresh token disabled all four Google
      // connectors. Observed in production: Drive's and Photos' tokens had expired months
      // earlier, Gmail's was valid and accepted by Google, and every `connector sync gmail`
      // failed with Drive's `invalid_grant: Bad Request`. Re-authing gmail could never fix
      // it, and `connector pause google_drive` did not either — pause gates the scheduler,
      // not this direct mesh call. The `resolved === null` guard above already skipped an
      // ABSENT key, which is why `vault delete` worked where `pause` did not; that asymmetry
      // was the bug, not the guard.
      recordGoogleCredentialFailure(ctx, id, err);
      continue;
    }
    // Gmail and Calendar ALONE get their token's scopes (they list the archive, and the event writes,
    // only for a token holding the scope; Calendar's from its own key only, never `google.oauth`).
    // Drive, Photos and Meet are given the access token and nothing else.
    const scopes = await readGoogleOAuthScopesForSpawnEnv(ctx.vault, id); // NOSONAR S9382: bundle order, as the token read above
    googleServers[id] = wrap(
      {
        ...connectorSpawn(GOOGLE_BUNDLE_SPAWNS[id]),
        env: extensionProcessEnv({
          GOOGLE_OAUTH_ACCESS_TOKEN: token,
          ...(scopes === undefined ? {} : { GOOGLE_OAUTH_SCOPES: scopes }),
        }),
      },
      id,
      ctx,
    );
  }
  const registered = Object.keys(googleServers).sort((a, b) => a.localeCompare(b));
  if (registered.length === 0) {
    return registered;
  }
  return occupySlot(ctx, claim, "google", googleServers) ? registered : [];
}

/**
 * As `recordGoogleCredentialFailure`: the reason is a fixed text, never the error's own, which can
 * carry what the provider answered.
 */
function recordMicrosoftCredentialFailure(
  ctx: MeshSpawnContext,
  id: MicrosoftConnectorServiceId,
  key: string,
  err: unknown,
): void {
  const parseErrors = Object.values(microsoftOAuthAccessFromConfig(id, key).parseErrors);
  const reason = classifyCredentialFailure(err, parseErrors, {
    help: MICROSOFT_OAUTH_CLIENT_ID_HELP,
    variable: "NIMBUS_OAUTH_MICROSOFT_CLIENT_ID",
  });
  ctx.logger?.warn(
    { serviceId: id, reason },
    "microsoft credential unusable — skipping this connector, others in the bundle still start",
  );
  if (ctx.healthDb !== undefined) {
    transitionHealth(ctx.healthDb, id, { type: "persistent_error", error: reason });
  }
}

/**
 * Starts the MCP subprocesses of the signed-in ones of OneDrive, Outlook and Teams, each with the
 * token of its own sign-in (`resolveMicrosoftKey`).
 * `getMicrosoftToken` is injectable so a test supplies a fake without `mock.module` (which leaks
 * across files under `--no-isolate`); production uses the real resolver.
 */
export async function ensureMicrosoftBundleMcp(
  ctx: MeshSpawnContext,
  getMicrosoftToken: typeof getValidMicrosoftAccessToken = getValidMicrosoftAccessToken,
): Promise<void> {
  const claim = claimSlot(ctx, LAZY_MESH.microsoftBundle);
  if (claim === undefined) return;
  const servers: Record<string, ServerSpec> = {};
  // In order: two refreshes may not write the Vault at once (macOS rewrites one key index).
  await inOrder(["onedrive", "outlook", "teams"] as const, async (id) => {
    const key = await resolveMicrosoftKey(ctx.vault, id);
    if (key === null) return;
    let token: string;
    try {
      token = await getMicrosoftToken(ctx.vault, id);
    } catch (err) {
      recordMicrosoftCredentialFailure(ctx, id, key, err);
      return;
    }
    const scopes =
      id === "outlook" ? await readMicrosoftOAuthScopesForOutlookEnv(ctx.vault) : undefined;
    const env = extensionProcessEnv({
      MICROSOFT_OAUTH_ACCESS_TOKEN: token,
      ...(scopes === undefined ? {} : { MICROSOFT_OAUTH_SCOPES: scopes }),
    });
    servers[id] = wrap({ ...connectorSpawn(id), env }, id, ctx);
  });
  if (Object.keys(servers).length === 0) return;
  occupySlot(ctx, claim, "ms", servers);
}
