import { runPKCEFlow } from "../../auth/pkce.ts";
import type { ConnectorSignInKind as CatalogSignInKind } from "../../catalog/catalog-list.ts";
import {
  type ConnectorServiceId,
  credentialsReusedFrom,
  defaultSyncIntervalMsForService,
  normalizeConnectorServiceId,
  oauthUnsupportedDetail,
} from "../../connectors/connector-catalog.ts";
import { CONNECTOR_VAULT_SECRET_KEYS } from "../../connectors/connector-secrets-manifest.ts";
import {
  deleteConnectorSecret,
  readConnectorSecret,
  writeConnectorSecret,
} from "../../connectors/connector-vault.ts";
import { isGatewaySyncableServiceId } from "../../connectors/gateway-syncable-ids.ts";
import { normaliseGithubApiBase } from "../../connectors/github-api-base.ts";
import { cursorForNewToken } from "../../connectors/github-sync-cursor.ts";
import { retiredConnectorReason } from "../../connectors/retired-connectors.ts";
import { loadSchedulerState, setSchedulerCursor } from "../../sync/scheduler-store.ts";
import { ConnectorRpcError, parseServiceArg } from "../connector-rpc-shared.ts";
import { connectorAuthConfluence, connectorAuthJira } from "./auth/atlassian.ts";
import {
  connectorAuthAws,
  connectorAuthAzure,
  connectorAuthGcp,
  connectorAuthIac,
  connectorAuthKubernetes,
} from "./auth/cloud-platforms.ts";
import { connectorAuthOAuthPkce, oauthClientConfigForProvider } from "./auth/oauth.ts";
import {
  connectorAuthDatadog,
  connectorAuthGrafana,
  connectorAuthNewrelic,
  connectorAuthSentry,
} from "./auth/observability.ts";
import { aliasedStringField, PAT_TOKEN_FIELDS } from "./auth/request-fields.ts";
import { connectorAuthBitbucket, connectorAuthGitlab } from "./auth/source-forges.ts";
import {
  connectorAuthDiscord,
  connectorAuthJenkins,
  connectorAuthPagerduty,
} from "./auth/team-tools.ts";
import { type PatConnectorAuthHandler, tokenOnlyConnectorAuth } from "./auth/token-only.ts";
import { GATEWAY_ONLY_AUTH_HANDLERS } from "./auth-gateway-only.ts";
import { authSuccess, verifyBeforeStoreWithScopes } from "./auth-verify.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "./context.ts";

export { oauthClientConfigForProvider } from "./auth/oauth.ts";

/**
 * The GitHub Enterprise Server base the caller supplied, normalised, or `null` for github.com
 * (left out or blank, the GitLab rule). A value that is not a string, or does not validate, throws
 * -32602 BEFORE the probe or any write; the message is the validator's fixed reason and never
 * echoes the value.
 */
function githubBaseFromRequest(rec: Record<string, unknown> | undefined): string | null {
  const raw = rec?.["apiBaseUrl"] ?? rec?.["api_base"];
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new ConnectorRpcError(
      -32602,
      "Invalid GitHub Enterprise Server URL. Nothing was stored.",
    );
  }
  if (raw.trim() === "") return null;
  const n = normaliseGithubApiBase(raw);
  if (!n.ok) {
    throw new ConnectorRpcError(
      -32602,
      `Invalid GitHub Enterprise Server URL: ${n.reason}. Nothing was stored.`,
    );
  }
  return n.base;
}

/**
 * GitHub's two services sync from ONE Vault credential and ONE optional `github.api_base`. The
 * single `connector.auth github` path is the only writer of that key (a `gh` adoption calls this
 * same handler), so the cursor rule lives here once.
 *
 * Switching instance (github.com to a GHES, a GHES to another, or back) clears BOTH sync cursors
 * (`github`, `github_actions`) because they were issued by the previous instance. It never
 * removes indexed items: that is `removeConnectorIndexData`, which is the owner's explicit
 * `connector remove`. An unchanged base clears nothing.
 */
const GITHUB_FAMILY = ["github", "github_actions", "github_billing", "github_security"] as const;

async function connectorAuthGithub(ctx: ConnectorRpcHandlerContext): Promise<ConnectorRpcHit> {
  const token = aliasedStringField(ctx.rec, PAT_TOKEN_FIELDS);
  if (token === "") {
    throw new ConnectorRpcError(-32602, "Missing personalAccessToken for github");
  }
  // Validate BEFORE the probe: an invalid base must never cause a request.
  const base = githubBaseFromRequest(ctx.rec);
  const probed = await verifyBeforeStoreWithScopes(
    ctx,
    "github",
    base === null ? { pat: token } : { pat: token, api_base: base },
  );
  // The running child reads the PAT and the base at spawn only, so ANY outcome of the writes below
  // (including a throw midway) must retire it. A refused or invalid auth threw above, before any
  // write, and never reaches this.
  try {
    const previous = await readConnectorSecret(ctx.vault, "github", "api_base");
    const previousToken = await readConnectorSecret(ctx.vault, "github", "pat");
    // Fail closed on a partial write: the old PAT goes FIRST and the new one is written LAST, so a
    // throw anywhere in between leaves NO PAT. A new enterprise PAT can then never sit beside an
    // absent (or the previous) base and be sent to the wrong host.
    await deleteConnectorSecret(ctx.vault, "github", "pat");
    if (base === null) {
      await deleteConnectorSecret(ctx.vault, "github", "api_base");
    } else {
      await writeConnectorSecret(ctx.vault, "github", "api_base", base);
    }
    await writeConnectorSecret(ctx.vault, "github", "pat", token);
    const now = Date.now();
    // github and its companions (Actions runs, billing usage, security alerts), each on its own interval.
    for (const id of GITHUB_FAMILY) {
      ctx.localIndex.ensureConnectorSchedulerRegistration(
        id,
        defaultSyncIntervalMsForService(id),
        now,
      );
    }
    if ((previous ?? null) !== base) {
      for (const id of GITHUB_FAMILY) ctx.localIndex.clearConnectorSyncCursor(id);
    } else if (previousToken !== token) {
      const db = ctx.localIndex.getDatabase();
      const cursor = cursorForNewToken(loadSchedulerState(db, "github")?.cursor ?? null);
      if (cursor !== null) setSchedulerCursor(db, "github", cursor);
      // What the old token could not read may be readable now, and the report says which it was.
      ctx.localIndex.clearConnectorSyncCursor("github_security");
    }
  } finally {
    ctx.connectorMesh?.restartGithub();
  }
  return authSuccess("github", probed.state, probed.scopes);
}

const PAT_CONNECTOR_AUTH_HANDLERS: Partial<Record<ConnectorServiceId, PatConnectorAuthHandler>> = {
  github: (c) => connectorAuthGithub(c),
  gitlab: (c) => connectorAuthGitlab(c),
  linear: tokenOnlyConnectorAuth({
    serviceId: "linear",
    tokenFields: [...PAT_TOKEN_FIELDS, "apiKey"],
    secretKey: "api_key",
    missingTokenMessage: "Missing API key for linear",
  }),
  bitbucket: (c) => connectorAuthBitbucket(c),
  discord: (c) => connectorAuthDiscord(c.rec, c.vault, c.localIndex),
  jenkins: (c) => connectorAuthJenkins(c),
  circleci: tokenOnlyConnectorAuth({
    serviceId: "circleci",
    tokenFields: PAT_TOKEN_FIELDS,
    secretKey: "api_token",
    missingTokenMessage: "Missing API token for circleci",
  }),
  pagerduty: (c) => connectorAuthPagerduty(c),
  kubernetes: (c) => connectorAuthKubernetes(c.rec, c.vault, c.localIndex),
  aws: (c) => connectorAuthAws(c.rec, c.vault, c.localIndex),
  azure: (c) => connectorAuthAzure(c.rec, c.vault, c.localIndex),
  gcp: (c) => connectorAuthGcp(c.rec, c.vault, c.localIndex),
  iac: (c) => connectorAuthIac(c.rec, c.vault, c.localIndex),
  grafana: (c) => connectorAuthGrafana(c.rec, c.vault, c.localIndex),
  ...GATEWAY_ONLY_AUTH_HANDLERS,
  sentry: (c) => connectorAuthSentry(c.rec, c.vault, c.localIndex),
  newrelic: (c) => connectorAuthNewrelic(c.rec, c.vault, c.localIndex),
  datadog: (c) => connectorAuthDatadog(c.rec, c.vault, c.localIndex),
  jira: (c) => connectorAuthJira(c),
  confluence: (c) => connectorAuthConfluence(c),
};

/** The services `connector.auth` sets up from a token or other flags rather than OAuth. */
export function patConnectorAuthServiceIds(): ConnectorServiceId[] {
  return Object.keys(PAT_CONNECTOR_AUTH_HANDLERS) as ConnectorServiceId[];
}

/**
 * Why `connector.auth` cannot set up `id`, and what the user should run instead — or `null` when it
 * can (the service has an OAuth profile).
 *
 * Only reached for a service with no PAT handler. Before #1531 such a service fell through to the
 * OAuth path, which threw its internal "does not use OAuth" error, and that text pointed back at
 * `connector.auth <svc>` — the command that had just failed. So the refusal happens HERE, before
 * OAuth, and names a command that works:
 *  - a service that syncs with another service's credential → authenticate that service;
 *  - otherwise → `nimbus vault set` for each of the service's manifest keys. That path is
 *    HITL-gated per key, and deliberately stays the only one: `connector.auth` does not grow a
 *    generic, ungated Vault-write arm for these services.
 */
export function connectorAuthUnavailableMessage(id: ConnectorServiceId): string | null {
  const retired = retiredConnectorReason(id);
  if (retired !== undefined) return retired;
  const detail = oauthUnsupportedDetail(id);
  if (detail === undefined || PAT_CONNECTOR_AUTH_HANDLERS[id] !== undefined) {
    return null;
  }
  const reusedFrom = credentialsReusedFrom(id);
  if (reusedFrom !== undefined && PAT_CONNECTOR_AUTH_HANDLERS[reusedFrom] !== undefined) {
    return (
      `${id} has no credential of its own — it ${detail}. ` +
      `Set up ${reusedFrom} instead with \`nimbus connector auth ${reusedFrom}\`.`
    );
  }
  const keys: readonly string[] = CONNECTOR_VAULT_SECRET_KEYS[id];
  if (keys.length === 0) {
    return `${id} has no \`nimbus connector auth\` flow — it ${detail}.`;
  }
  const commands = keys.map((k) => `  nimbus vault set ${k}`).join("\n");
  return (
    `${id} has no \`nimbus connector auth\` flow — it ${detail}. ` +
    "Store its settings in the Vault instead (each write asks for your approval; set the ones your setup uses):\n" +
    commands
  );
}

/** How a client should offer a connector's sign-in during onboarding (role packs P5, presentation). */
export type ConnectorSignInKind = CatalogSignInKind;

/** One personal token (Azure DevOps: and the organization), which the desktop takes in fields of its own. */
const TOKEN_SIGN_IN: ReadonlySet<string> = new Set(["monday", "azure_devops"]);
const ATLASSIAN_SIGN_IN: ReadonlySet<string> = new Set(["jira", "confluence"]);

/**
 * Derived from the SAME table `handleConnectorAuth` dispatches on, so it cannot drift from the
 * handler: `browser` is exactly the ids that reach the OAuth PKCE arm (no PAT handler and
 * `connectorAuthUnavailableMessage` null); `atlassian` the two `parseAtlassianSiteCredentials` arms;
 * `token` monday.com and Azure DevOps; `local` the sources this handler refuses, with nothing to sign in to;
 * everything else, an unknown id included, is set up from a terminal.
 */
export function connectorSignInKind(id: string): ConnectorSignInKind {
  if (ATLASSIAN_SIGN_IN.has(id)) return "atlassian";
  if (TOKEN_SIGN_IN.has(id)) return "token";
  if (isGatewaySyncableServiceId(id)) return "local";
  const sid = normalizeConnectorServiceId(id);
  if (sid === null || sid !== id) return "terminal";
  if (PAT_CONNECTOR_AUTH_HANDLERS[sid] !== undefined) return "terminal";
  return connectorAuthUnavailableMessage(sid) === null ? "browser" : "terminal";
}

export async function handleConnectorAuth(
  ctx: ConnectorRpcHandlerContext,
): Promise<ConnectorRpcHit> {
  const { rec, vault, localIndex, openUrl } = ctx;
  const id = parseServiceArg(rec);
  const patHandler = PAT_CONNECTOR_AUTH_HANDLERS[id];
  if (patHandler !== undefined) {
    return patHandler(ctx);
  }
  const unavailable = connectorAuthUnavailableMessage(id);
  if (unavailable !== null) {
    throw new ConnectorRpcError(-32602, unavailable);
  }
  return connectorAuthOAuthPkce(
    id,
    rec,
    vault,
    localIndex,
    openUrl,
    ctx.resolveOAuthClientConfig ?? oauthClientConfigForProvider,
    ctx.runPkceFlow ?? runPKCEFlow,
  );
}
