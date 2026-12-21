import { randomUUID } from "node:crypto";

import { MCPClient } from "@mastra/mcp";
import { getValidCanvaAccessToken } from "../../auth/canva-access-token.ts";
import { getValidFigmaAccessToken } from "../../auth/figma-access-token.ts";
import {
  type GoogleConnectorOAuthServiceId,
  getValidGoogleAccessToken,
  resolveGoogleOAuthVaultKey,
} from "../../auth/google-access-token.ts";
// Deliberately NOT re-exported through `google-access-token.ts`: keep the classifier's SSoT
// import independent of the token functions, which tests replace through `GoogleTokenDeps`.
import { GOOGLE_OAUTH_PARSE_ERRORS } from "../../auth/google-oauth-parse-errors.ts";
import { getValidHubspotAccessToken } from "../../auth/hubspot-access-token.ts";
import { getValidMendeleyAccessToken } from "../../auth/mendeley-access-token.ts";
import { getValidMicrosoftAccessToken } from "../../auth/microsoft-access-token.ts";
import { getValidMiroAccessToken } from "../../auth/miro-access-token.ts";
import { getValidNotionAccessToken } from "../../auth/notion-access-token.ts";
import {
  readGoogleOAuthScopesForSpawnEnv,
  readMicrosoftOAuthScopesForOutlookEnv,
} from "../../auth/oauth-vault-tokens.ts";
import {
  getValidSalesforceAccessToken,
  getValidSalesforceAuth,
} from "../../auth/salesforce-access-token.ts";
import { getValidSlackAccessToken } from "../../auth/slack-access-token.ts";
import { getValidWorkdayAccessToken } from "../../auth/workday-access-token.ts";
import { getValidZoomAccessToken } from "../../auth/zoom-access-token.ts";
import { Config } from "../../config.ts";
import type { ExtensionManifest } from "../../extensions/manifest.ts";
import { extensionProcessEnv } from "../../extensions/spawn-env.ts";
import { stripTrailingSlashes } from "../../string/strip-trailing-slashes.ts";
import { isAtlassianCloudId } from "../atlassian-cloud-id.ts";
import { readBitbucketVaultCredential } from "../bitbucket-credential.ts";
import { readConnectorSecret } from "../connector-vault.ts";
import { readGithubCredentialPair } from "../github-api-base.ts";
import { transitionHealth } from "../health.ts";
import { isPagerdutyFromEmail } from "../pagerduty-from-email.ts";
import {
  manifestForFirstParty,
  manifestWithExtraNetworkHosts,
  siteUrlWithScheme,
  storedUrlHosts,
} from "./first-party-manifests.ts";
import { connectorSpawn, LAZY_MESH } from "./keys.ts";
import { obsidianDailyNoteGrant } from "./obsidian-daily-note-grant.ts";
import { buildPhase3Servers } from "./phase3-config.ts";
import type { MeshSpawnContext, ServerSpec } from "./slot.ts";
import { wrapServerSpec } from "./wrap-server-spec.ts";

function wrap(spec: ServerSpec, serviceId: string, ctx: MeshSpawnContext): ServerSpec {
  return wrapServerSpec(spec, manifestForFirstParty(serviceId), ctx.sandboxCwd);
}

/**
 * For a connector whose MCP process calls a host taken from CONFIG rather than a fixed vendor
 * endpoint. The static manifest cannot name that host, so on a per-host sandbox (Linux with the
 * helper) the process could not reach its own API, and on macOS, which enforces only ports, it could
 * not reach one on a port nothing else declared. Merges the configured URL's host into the
 * manifest; an absent or unparseable URL adds nothing, leaving the static allowlist as it was.
 *
 * Returns the MANIFEST, not a wrapped spec: each site still calls `wrapServerSpec` itself, which is
 * the shape the I15 static rule (D10) recognises around a `connectorSpawn` literal.
 */
function manifestWithConfiguredHost(
  serviceId: string,
  configuredUrl: string | null,
): ExtensionManifest {
  const hosts = configuredUrl === null ? [] : storedUrlHosts(serviceId, configuredUrl);
  // The URL is one the owner stored for this connector (Vault), so its host is the owner's.
  return manifestWithExtraNetworkHosts(serviceId, hosts, { ownerConfigured: hosts });
}

export async function ensurePhase3BundleMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.phase3Bundle;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const generation = ctx.slotGeneration?.(slotKey);
  const servers = await buildPhase3Servers(ctx.vault, ctx.sandboxCwd);
  // Retired (or filled by another spawn) while the Vault was read: what was read may predate a
  // `connector.auth`, so install nothing; the next use reads the Vault again.
  if (ctx.slotGeneration !== undefined && ctx.slotGeneration(slotKey) !== generation) return;
  if (Object.keys(servers).length === 0) {
    return;
  }
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-phase3-${randomUUID()}`,
      servers,
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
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
  google_photos: "google-photos",
  google_meet: "google-meet",
  google_calendar: "google-calendar",
};

const GOOGLE_BUNDLE_IDS = Object.keys(GOOGLE_BUNDLE_SPAWNS) as GoogleConnectorOAuthServiceId[];

/**
 * A FIXED classification of why a Google credential could not produce a token — never the
 * error text itself.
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
function classifyGoogleCredentialFailure(err: unknown): string {
  const message = err instanceof Error ? err.message : "";
  const parseFailure = Object.values(GOOGLE_OAUTH_PARSE_ERRORS).includes(message);
  return parseFailure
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
  const reason = classifyGoogleCredentialFailure(err);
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
 * Starts Google Drive / Gmail / Google Photos MCP subprocesses for which a vault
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
  const slotKey = LAZY_MESH.googleBundle;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return [];
  }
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
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-google-${randomUUID()}`,
      servers: googleServers,
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
  return registered;
}

/**
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * Starts OneDrive + Outlook + Teams MCP subprocesses when `microsoft.oauth` is present (shared token).
 * `getMicrosoftToken` is injectable so a test supplies a fake without `mock.module` (which leaks
 * across files under `--no-isolate`); production uses the real resolver.
 */
export async function ensureMicrosoftBundleMcp(
  ctx: MeshSpawnContext,
  getMicrosoftToken: typeof getValidMicrosoftAccessToken = getValidMicrosoftAccessToken,
): Promise<void> {
  const slotKey = LAZY_MESH.microsoftBundle;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const token = await getMicrosoftToken(ctx.vault);
  const outlookScopes = await readMicrosoftOAuthScopesForOutlookEnv(ctx.vault);
  const outlookEnv = extensionProcessEnv({
    MICROSOFT_OAUTH_ACCESS_TOKEN: token,
    ...(outlookScopes === undefined ? {} : { MICROSOFT_OAUTH_SCOPES: outlookScopes }),
  });
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-ms-${randomUUID()}`,
      servers: {
        onedrive: wrap(
          {
            ...connectorSpawn("onedrive"),
            env: extensionProcessEnv({ MICROSOFT_OAUTH_ACCESS_TOKEN: token }),
          },
          "onedrive",
          ctx,
        ),
        outlook: wrap(
          {
            ...connectorSpawn("outlook"),
            env: outlookEnv,
          },
          "outlook",
          ctx,
        ),
        teams: wrap(
          {
            ...connectorSpawn("teams"),
            env: extensionProcessEnv({ MICROSOFT_OAUTH_ACCESS_TOKEN: token }),
          },
          "teams",
          ctx,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

/**
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * Starts GitHub MCP when `github.pat` is present in the Vault.
 */
export async function ensureGithubMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.github;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const pair = await readGithubCredentialPair((k) => readConnectorSecret(ctx.vault, "github", k));
  const pat = pair.kind === "ok" ? pair.pat : null;
  if (pair.kind === "ok" && (pat === null || pat === "")) {
    return;
  }
  // Absent api_base = github.com. PRESENT but not valid FAILS CLOSED: the PAT stored beside a
  // GitHub Enterprise Server base is an enterprise credential, so it is never handed to a child
  // that would then talk to api.github.com. No spawn: the slot stays unconfigured.
  // The PAT and base are read as ONE pair (base, PAT, base again), so a re-auth landing between the
  // reads never hands a PAT to a child that talks to the other instance; an unstable read spawns
  // nothing this time and the next ensure retries.
  if (pair.kind !== "ok" || pat === null) {
    ctx.logger?.warn(
      { service: "github" },
      "github: the stored api_base is not a valid GitHub Enterprise Server base, or changed while read; not starting the connector",
    );
    return;
  }
  const resolved = pair.base;
  // GITHUB_API_BASE_URL is set ONLY for a GHES base (the connector's own default is github.com), and
  // the GHES host joins both children's sandbox network additively (the same merge GitLab uses).
  const ghesRoot = resolved.host === null ? null : resolved.restRoot;
  ctx.recordGithubInstance?.(resolved.host);
  const githubEnv = extensionProcessEnv(
    ghesRoot === null ? { GITHUB_PAT: pat } : { GITHUB_PAT: pat, GITHUB_API_BASE_URL: ghesRoot },
  );
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-github-${randomUUID()}`,
      servers: {
        github: wrapServerSpec(
          {
            ...connectorSpawn("github"),
            env: githubEnv,
          },
          manifestWithConfiguredHost("github", ghesRoot),
          ctx.sandboxCwd,
        ),
        github_actions: wrapServerSpec(
          {
            ...connectorSpawn("github-actions"),
            env: githubEnv,
          },
          manifestWithConfiguredHost("github_actions", ghesRoot),
          ctx.sandboxCwd,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

/**
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * Starts GitLab MCP when `gitlab.pat` is present in the Vault.
 */
export async function ensureGitlabMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.gitlab;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const pat = await readConnectorSecret(ctx.vault, "gitlab", "pat");
  if (pat === null || pat === "") {
    return;
  }
  const apiBase = await readConnectorSecret(ctx.vault, "gitlab", "api_base");
  const trimmedBase =
    apiBase !== null && apiBase.trim() !== "" ? stripTrailingSlashes(apiBase) : null;
  const gitlabServerEnv = extensionProcessEnv(
    trimmedBase === null
      ? { GITLAB_PAT: pat }
      : { GITLAB_PAT: pat, GITLAB_API_BASE_URL: trimmedBase },
  );
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-gitlab-${randomUUID()}`,
      servers: {
        gitlab: wrapServerSpec(
          {
            ...connectorSpawn("gitlab"),
            env: gitlabServerEnv,
          },
          manifestWithConfiguredHost("gitlab", trimmedBase),
          ctx.sandboxCwd,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

export async function ensureBitbucketMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.bitbucket;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const cred = await readBitbucketVaultCredential(ctx.vault);
  if (cred.kind === "none") {
    return;
  }
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-bitbucket-${randomUUID()}`,
      servers: {
        bitbucket: wrap(
          {
            ...connectorSpawn("bitbucket"),
            env: extensionProcessEnv({
              BITBUCKET_USERNAME: cred.user,
              BITBUCKET_APP_PASSWORD: cred.secret,
            }),
          },
          "bitbucket",
          ctx,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

/**
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * Starts Slack MCP when `slack.oauth` is present in the Vault.
 */
export async function ensureSlackMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.slack;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  let token: string;
  try {
    token = await getValidSlackAccessToken(ctx.vault);
  } catch {
    return;
  }
  if (token === "") {
    return;
  }
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-slack-${randomUUID()}`,
      servers: {
        slack: wrap(
          {
            ...connectorSpawn("slack"),
            env: extensionProcessEnv({ SLACK_USER_ACCESS_TOKEN: token }),
          },
          "slack",
          ctx,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

/**
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * Starts Linear MCP when `linear.api_key` is present in the Vault.
 */
export async function ensureLinearMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.linear;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const apiKey = await readConnectorSecret(ctx.vault, "linear", "api_key");
  if (apiKey === null || apiKey === "") {
    return;
  }
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-linear-${randomUUID()}`,
      servers: {
        linear: wrap(
          {
            ...connectorSpawn("linear"),
            env: extensionProcessEnv({ LINEAR_API_KEY: apiKey }),
          },
          "linear",
          ctx,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

/**
 * The optional `JIRA_CLOUD_ID` variable of the Jira child: the stored, trimmed Atlassian cloud id
 * when it is a well-formed one, else nothing (an absent key reads `null`). Leaving the variable out
 * lets the connector discover the id from `_edge/tenant_info` on an `*.atlassian.net` site; a
 * malformed stored value is dropped rather than handed to the child. The caller spreads this into
 * the `extensionProcessEnv` argument (I1), which adds the baseline and nothing else.
 */
export function jiraCloudIdEnv(stored: string | null): Record<string, string> {
  const cloudId = stored?.trim() ?? "";
  return cloudId !== "" && isAtlassianCloudId(cloudId) ? { JIRA_CLOUD_ID: cloudId } : {};
}

export async function ensureJiraMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.jira;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const token = await readConnectorSecret(ctx.vault, "jira", "api_token");
  const email = await readConnectorSecret(ctx.vault, "jira", "email");
  const baseUrl = await readConnectorSecret(ctx.vault, "jira", "base_url");
  const cloudId = await readConnectorSecret(ctx.vault, "jira", "cloud_id");
  if (
    token === null ||
    token === "" ||
    email === null ||
    email === "" ||
    baseUrl === null ||
    baseUrl === ""
  ) {
    return;
  }
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-jira-${randomUUID()}`,
      servers: {
        jira: wrapServerSpec(
          {
            ...connectorSpawn("jira"),
            env: extensionProcessEnv({
              JIRA_API_TOKEN: token,
              JIRA_EMAIL: email,
              JIRA_BASE_URL: baseUrl,
              ...jiraCloudIdEnv(cloudId),
            }),
          },
          manifestWithConfiguredHost("jira", siteUrlWithScheme(baseUrl)),
          ctx.sandboxCwd,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

/**
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * Starts Notion MCP when `notion.oauth` is present and a valid access token can be resolved.
 */
export async function ensureNotionMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.notion;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const raw = await readConnectorSecret(ctx.vault, "notion", "oauth");
  if (raw === null || raw === "") {
    return;
  }
  let accessToken: string;
  try {
    accessToken = await getValidNotionAccessToken(ctx.vault);
  } catch {
    return;
  }
  if (accessToken === "") {
    return;
  }
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-notion-${randomUUID()}`,
      servers: {
        notion: wrap(
          {
            ...connectorSpawn("notion"),
            env: extensionProcessEnv({ NOTION_ACCESS_TOKEN: accessToken }),
          },
          "notion",
          ctx,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

/**
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * Starts Mendeley MCP when `mendeley.oauth` is present and a valid access token can be resolved.
 */
export async function ensureMendeleyMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.mendeley;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const raw = await readConnectorSecret(ctx.vault, "mendeley", "oauth");
  if (raw === null || raw === "") {
    return;
  }
  let accessToken: string;
  try {
    accessToken = await getValidMendeleyAccessToken(ctx.vault);
  } catch {
    return;
  }
  if (accessToken === "") {
    return;
  }
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-mendeley-${randomUUID()}`,
      servers: {
        mendeley: wrap(
          {
            ...connectorSpawn("mendeley"),
            env: extensionProcessEnv({ MENDELEY_ACCESS_TOKEN: accessToken }),
          },
          "mendeley",
          ctx,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

export async function ensureConfluenceMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.confluence;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const token = await readConnectorSecret(ctx.vault, "confluence", "api_token");
  const em = await readConnectorSecret(ctx.vault, "confluence", "email");
  const baseUrl = await readConnectorSecret(ctx.vault, "confluence", "base_url");
  if (
    token === null ||
    token === "" ||
    em === null ||
    em === "" ||
    baseUrl === null ||
    baseUrl === ""
  ) {
    return;
  }
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-confluence-${randomUUID()}`,
      servers: {
        confluence: wrapServerSpec(
          {
            ...connectorSpawn("confluence"),
            env: extensionProcessEnv({
              CONFLUENCE_API_TOKEN: token,
              CONFLUENCE_EMAIL: em,
              CONFLUENCE_BASE_URL: baseUrl,
            }),
          },
          manifestWithConfiguredHost("confluence", siteUrlWithScheme(baseUrl)),
          ctx.sandboxCwd,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

export async function ensureDiscordMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.discord;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const enabled = await readConnectorSecret(ctx.vault, "discord", "enabled");
  const token = await readConnectorSecret(ctx.vault, "discord", "bot_token");
  if (enabled !== "1" || token === null || token === "") {
    return;
  }
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-discord-${randomUUID()}`,
      servers: {
        discord: wrap(
          {
            ...connectorSpawn("discord"),
            env: extensionProcessEnv({ DISCORD_BOT_TOKEN: token }),
          },
          "discord",
          ctx,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

export async function ensureJenkinsMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.jenkins;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const baseRaw = await readConnectorSecret(ctx.vault, "jenkins", "base_url");
  const user = await readConnectorSecret(ctx.vault, "jenkins", "username");
  const token = await readConnectorSecret(ctx.vault, "jenkins", "api_token");
  if (
    baseRaw === null ||
    baseRaw.trim() === "" ||
    user === null ||
    user.trim() === "" ||
    token === null ||
    token.trim() === ""
  ) {
    return;
  }
  const base = stripTrailingSlashes(baseRaw.trim());
  const jenkinsHosts = storedUrlHosts("jenkins", base);
  const jenkinsManifest = manifestWithExtraNetworkHosts("jenkins", jenkinsHosts, {
    ownerConfigured: jenkinsHosts,
  });
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-jenkins-${randomUUID()}`,
      servers: {
        jenkins: wrapServerSpec(
          {
            ...connectorSpawn("jenkins"),
            env: extensionProcessEnv({
              JENKINS_BASE_URL: base,
              JENKINS_USERNAME: user.trim(),
              JENKINS_API_TOKEN: token.trim(),
            }),
          },
          jenkinsManifest,
          ctx.sandboxCwd,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

export async function ensureCircleciMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.circleci;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const tok = await readConnectorSecret(ctx.vault, "circleci", "api_token");
  if (tok === null || tok.trim() === "") {
    return;
  }
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-circleci-${randomUUID()}`,
      servers: {
        circleci: wrap(
          {
            ...connectorSpawn("circleci"),
            env: extensionProcessEnv({ CIRCLECI_API_TOKEN: tok.trim() }),
          },
          "circleci",
          ctx,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

/**
 * The credential variables of the PagerDuty child: the API token and, when one is stored, the `From`
 * e-mail the connector's writes need (`PAGERDUTY_FROM_EMAIL`). An absent, blank or malformed one leaves the
 * variable out, so the reads keep working and only a write refuses. The caller wraps this in
 * `extensionProcessEnv` (I1), which adds the baseline and nothing else.
 */
export function pagerdutyEnvExtras(
  token: string,
  fromEmail: string | null,
): Record<string, string> {
  const email = fromEmail?.trim() ?? "";
  return {
    PAGERDUTY_API_TOKEN: token.trim(),
    ...(isPagerdutyFromEmail(email) ? { PAGERDUTY_FROM_EMAIL: email } : {}),
  };
}

export async function ensurePagerdutyMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.pagerduty;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const tok = await readConnectorSecret(ctx.vault, "pagerduty", "api_token");
  if (tok === null || tok.trim() === "") {
    return;
  }
  const fromEmail = await readConnectorSecret(ctx.vault, "pagerduty", "from_email");
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-pagerduty-${randomUUID()}`,
      servers: {
        pagerduty: wrap(
          {
            ...connectorSpawn("pagerduty"),
            env: extensionProcessEnv(pagerdutyEnvExtras(tok, fromEmail)),
          },
          "pagerduty",
          ctx,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

export async function ensureKubernetesMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.kubernetes;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const kc = await readConnectorSecret(ctx.vault, "kubernetes", "kubeconfig");
  if (kc === null || kc.trim() === "") {
    return;
  }
  const ctxRaw = await readConnectorSecret(ctx.vault, "kubernetes", "context");
  const kubeExtra: Record<string, string> = { KUBECONFIG: kc.trim() };
  if (ctxRaw !== null && ctxRaw.trim() !== "") {
    kubeExtra["KUBE_CONTEXT"] = ctxRaw.trim();
  }
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-kubernetes-${randomUUID()}`,
      servers: {
        kubernetes: wrap(
          {
            ...connectorSpawn("kubernetes"),
            env: extensionProcessEnv(kubeExtra),
          },
          "kubernetes",
          ctx,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

/**
 * The Obsidian spawn's manifest: the static base (`write: []`) plus the configured roots as READ
 * paths and `writePaths` as WRITE paths. `writePaths` is either nothing or exactly what
 * `obsidianDailyNoteGrant` prepared: today's daily-note FILE per vault (I15, B4b); exported so the
 * real-sandbox integration test confines
 * its probe with this same builder.
 */
export function obsidianSpawnManifest(
  roots: readonly string[],
  writePaths: readonly string[],
): ExtensionManifest {
  const obsidianBase = manifestForFirstParty("obsidian");
  return {
    ...obsidianBase,
    permissions: {
      ...obsidianBase.permissions,
      filesystem: {
        read: [...obsidianBase.permissions.filesystem.read, ...roots],
        write: [...obsidianBase.permissions.filesystem.write, ...writePaths],
      },
    },
    // Only with a grant, so a spawn without one is exactly the read-only spawn it always was.
    ...(writePaths.length === 0
      ? {}
      : { canonicalWritePaths: [...writePaths], canonicalWriteFiles: [...writePaths] }),
  };
}

/** The owner's approval covers the append right now. Absent or throwing: no (fail closed, logged). */
function obsidianWriteGrantApproved(ctx: MeshSpawnContext): boolean {
  const approved = ctx.obsidianWriteGrantEnabled;
  if (approved === undefined) return false;
  try {
    return approved() === true;
  } catch (err) {
    ctx.logger?.warn({ err }, "obsidian write grant: the approval could not be read; no write");
    return false;
  }
}

/**
 * The files this spawn may write: today's daily note (UTC) of each vault, prepared on the host by
 * `obsidianDailyNoteGrant`, behind the owner's approval; else nothing. With no approval nothing is
 * discovered or created, so the spawn is exactly the read-only one. `day` names the date the files
 * are for, so the mesh can restart the connector when the date changes.
 */
function obsidianWritePathsFor(
  ctx: MeshSpawnContext,
  roots: readonly string[],
): { readonly paths: readonly string[]; readonly day?: string } {
  const deps = ctx.obsidianWriteGrantDeps;
  if (deps === undefined || !obsidianWriteGrantApproved(ctx)) return { paths: [] };
  try {
    const grant = obsidianDailyNoteGrant(roots, deps);
    return { paths: grant.files, day: grant.day };
  } catch (err) {
    ctx.logger?.warn(
      { err },
      "obsidian write grant: the daily notes could not be prepared; no write",
    );
    return { paths: [] };
  }
}

async function startObsidianMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.obsidian;
  ctx.clearLazyIdle(slotKey);
  // A client granted yesterday's daily note is detached here, so this call spawns for today.
  ctx.obsidianRefreshStale?.();
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const vaultPaths = ctx.obsidianVaultPaths ?? [];
  if (vaultPaths.length === 0) {
    return;
  }
  const grant = obsidianWritePathsFor(ctx, vaultPaths);
  const writePaths = grant.paths;
  if (ctx.obsidianPreSpawn !== undefined) {
    try {
      // Windows: the profile's earlier ACEs are revoked BEFORE this spawn grants (fail closed).
      await ctx.obsidianPreSpawn({
        roots: vaultPaths,
        writePaths,
        ...(grant.day === undefined ? {} : { day: grant.day }),
      });
    } catch {
      return; // the hook logs; no client means no spawn
    }
    if (ctx.getLazyClient(slotKey) !== undefined) {
      ctx.scheduleLazyDisconnect(slotKey);
      return;
    }
  }
  const obsidianManifest = obsidianSpawnManifest(vaultPaths, writePaths);
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-obsidian-${randomUUID()}`,
      servers: {
        obsidian: wrapServerSpec(
          {
            ...connectorSpawn("obsidian"),
            env: extensionProcessEnv({ OBSIDIAN_VAULT_PATHS_JSON: JSON.stringify(vaultPaths) }),
          },
          obsidianManifest,
          ctx.sandboxCwd,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

/**
 * Starts the Obsidian MCP when vault paths are configured, through the context's
 * `obsidianSerial` when it has one (so a restart's stop and revoke never interleave with a spawn
 * decision). `Promise.try` runs the body immediately and turns any throw from it into a rejection,
 * so callers still see one failure channel.
 */
export function ensureObsidianMcp(ctx: MeshSpawnContext): Promise<void> {
  const serial = ctx.obsidianSerial;
  if (serial === undefined) return Promise.try(() => startObsidianMcp(ctx));
  return serial(() => startObsidianMcp(ctx));
}

/**
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * Starts Zoom MCP when `zoom.oauth` is present and a valid access token can be resolved.
 */
export async function ensureZoomMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.zoom;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const raw = await readConnectorSecret(ctx.vault, "zoom", "oauth");
  if (raw === null || raw === "") {
    return;
  }
  let accessToken: string;
  try {
    accessToken = await getValidZoomAccessToken(ctx.vault);
  } catch {
    return;
  }
  if (accessToken === "") {
    return;
  }
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-zoom-${randomUUID()}`,
      servers: {
        zoom: wrap(
          {
            ...connectorSpawn("zoom"),
            env: extensionProcessEnv({ ZOOM_TOKEN: accessToken }),
          },
          "zoom",
          ctx,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

/**
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * Starts HubSpot MCP when `hubspot.oauth` is present and a valid access token can be resolved.
 */
export async function ensureHubspotMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.hubspot;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const raw = await readConnectorSecret(ctx.vault, "hubspot", "oauth");
  if (raw === null || raw === "") {
    return;
  }
  let accessToken: string;
  try {
    accessToken = await getValidHubspotAccessToken(ctx.vault);
  } catch {
    return;
  }
  if (accessToken === "") {
    return;
  }
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-hubspot-${randomUUID()}`,
      servers: {
        hubspot: wrap(
          {
            ...connectorSpawn("hubspot"),
            env: extensionProcessEnv({ HUBSPOT_TOKEN: accessToken }),
          },
          "hubspot",
          ctx,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

/**
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * Starts Miro MCP when `miro.oauth` is present and a valid access token can be resolved.
 */
export async function ensureMiroMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.miro;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const raw = await readConnectorSecret(ctx.vault, "miro", "oauth");
  if (raw === null || raw === "") {
    return;
  }
  let accessToken: string;
  try {
    accessToken = await getValidMiroAccessToken(ctx.vault);
  } catch {
    return;
  }
  if (accessToken === "") {
    return;
  }
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-miro-${randomUUID()}`,
      servers: {
        miro: wrap(
          {
            ...connectorSpawn("miro"),
            env: extensionProcessEnv({ MIRO_TOKEN: accessToken }),
          },
          "miro",
          ctx,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

/**
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * Starts Canva MCP when `canva.oauth` is present and a valid access token can be resolved.
 */
export async function ensureCanvaMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.canva;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const raw = await readConnectorSecret(ctx.vault, "canva", "oauth");
  if (raw === null || raw === "") {
    return;
  }
  let accessToken: string;
  try {
    accessToken = await getValidCanvaAccessToken(ctx.vault);
  } catch {
    return;
  }
  if (accessToken === "") {
    return;
  }
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-canva-${randomUUID()}`,
      servers: {
        canva: wrap(
          {
            ...connectorSpawn("canva"),
            env: extensionProcessEnv({ CANVA_TOKEN: accessToken }),
          },
          "canva",
          ctx,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

/**
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * Starts Figma MCP when BOTH `figma.oauth` (a resolvable access token) AND the
 * non-secret `figma.team_id` are present in the Vault.
 */
export async function ensureFigmaMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.figma;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const raw = await readConnectorSecret(ctx.vault, "figma", "oauth");
  const teamId = (await readConnectorSecret(ctx.vault, "figma", "team_id"))?.trim() ?? "";
  if (raw === null || raw === "" || teamId === "") {
    return;
  }
  let accessToken: string;
  try {
    accessToken = await getValidFigmaAccessToken(ctx.vault);
  } catch {
    return;
  }
  if (accessToken === "") {
    return;
  }
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-figma-${randomUUID()}`,
      servers: {
        figma: wrap(
          {
            ...connectorSpawn("figma"),
            env: extensionProcessEnv({ FIGMA_TOKEN: accessToken, FIGMA_TEAM_ID: teamId }),
          },
          "figma",
          ctx,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

/**
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * Starts Salesforce MCP when `salesforce.oauth` is present and a valid access
 * token + instance_url can be resolved. The instance_url is a per-tenant API
 * host discovered at OAuth time, so it is added to the sandbox manifest at spawn
 * via the Jenkins-style extra-hosts pattern (direct wrapServerSpec, not wrap()).
 */
export async function ensureSalesforceMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.salesforce;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const raw = await readConnectorSecret(ctx.vault, "salesforce", "oauth");
  if (raw === null || raw === "") {
    return;
  }
  let auth: { accessToken: string; instanceUrl: string };
  try {
    auth = await getValidSalesforceAuth(
      () => getValidSalesforceAccessToken(ctx.vault),
      () => readConnectorSecret(ctx.vault, "salesforce", "oauth"),
    );
  } catch {
    return;
  }
  if (auth.accessToken === "" || auth.instanceUrl === "") {
    return;
  }
  const sfHosts = storedUrlHosts("salesforce", auth.instanceUrl);
  const manifest = manifestWithExtraNetworkHosts(
    "salesforce",
    sfHosts,
    // The instance URL arrives in the OAuth token response, so Salesforce chose it, not the owner.
    { ownerConfigured: [] },
  );
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-salesforce-${randomUUID()}`,
      servers: {
        salesforce: wrapServerSpec(
          {
            ...connectorSpawn("salesforce"),
            env: extensionProcessEnv({
              SALESFORCE_ACCESS_TOKEN: auth.accessToken,
              SALESFORCE_INSTANCE_URL: auth.instanceUrl,
            }),
          },
          manifest,
          ctx.sandboxCwd,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

/**
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * Starts Workday MCP when `workday.oauth` is present, a valid access token can
 * be resolved, and the tenant host + tenant name are configured. The per-tenant
 * host is added to the sandbox manifest at spawn via the Salesforce-style
 * extra-hosts pattern (direct wrapServerSpec, not wrap()).
 */
export async function ensureWorkdayMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.workday;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const raw = await readConnectorSecret(ctx.vault, "workday", "oauth");
  if (raw === null || raw === "") {
    return;
  }
  const tenantHost = Config.workdayTenantHost.trim();
  const tenant = Config.workdayTenant.trim();
  if (tenantHost === "" || tenant === "") {
    return;
  }
  let accessToken: string;
  try {
    accessToken = await getValidWorkdayAccessToken(ctx.vault);
  } catch {
    return;
  }
  if (accessToken === "") {
    return;
  }
  const hosts = storedUrlHosts("workday", tenantHost);
  const manifest = manifestWithExtraNetworkHosts("workday", hosts, { ownerConfigured: hosts });
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-workday-${randomUUID()}`,
      servers: {
        workday: wrapServerSpec(
          {
            ...connectorSpawn("workday"),
            env: extensionProcessEnv({
              WORKDAY_ACCESS_TOKEN: accessToken,
              WORKDAY_TENANT_HOST: tenantHost,
              WORKDAY_TENANT: tenant,
            }),
          },
          manifest,
          ctx.sandboxCwd,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}

/**
 * Starts the iCloud Mail (IMAP/SMTP) + iCloud Calendar (CalDAV) MCP when BOTH
 * `apple.icloud_email` AND `apple.icloud_app_password` are present in the Vault
 * (the single app-specific password authenticates all three protocols). The
 * iCloud IMAP (993) / SMTP (587) hosts are on non-443 ports, so their concrete
 * `imap.mail.me.com:993` / `smtp.mail.me.com:587` host:port entries are added to
 * the sandbox network allow-list at spawn time, mirroring phase3AddImapMcp;
 * `caldav.icloud.com` is declared statically in the apple manifest. (The
 * per-account `p##-caldav.icloud.com` partition host is resolved at runtime
 * inside server.ts; under per-host gating (Linux) CalDAV degrades — see the apple
 * manifest note.)
 */
export async function ensureAppleMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.apple;
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const email = await readConnectorSecret(ctx.vault, "apple", "icloud_email");
  const appPw = await readConnectorSecret(ctx.vault, "apple", "icloud_app_password");
  if (email === null || email === "" || appPw === null || appPw === "") {
    return;
  }
  // iCloud IMAP/SMTP are fixed, non-443 host:port endpoints (993 / 587); add
  // them to the apple manifest's network allow-list at spawn.
  const appleManifest = manifestWithExtraNetworkHosts(
    "apple",
    ["imap.mail.me.com:993", "smtp.mail.me.com:587"],
    { ownerConfigured: [] },
  ); // fixed endpoints written in code
  ctx.setLazyClient(
    slotKey,
    new MCPClient({
      id: `nimbus-apple-${randomUUID()}`,
      servers: {
        apple: wrapServerSpec(
          {
            ...connectorSpawn("apple"),
            env: extensionProcessEnv({
              APPLE_ICLOUD_EMAIL: email,
              APPLE_ICLOUD_APP_PASSWORD: appPw,
            }),
          },
          appleManifest,
          ctx.sandboxCwd,
        ),
      },
    }),
  );
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}
