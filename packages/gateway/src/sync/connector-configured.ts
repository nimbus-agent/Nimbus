// packages/gateway/src/sync/connector-configured.ts

import { resolveGoogleOAuthVaultKey } from "../auth/google-access-token.ts";
import { TEAM_CREDENTIAL_SYNC_CONNECTORS } from "../config/nimbus-toml-connectors.ts";
import { hasUsableAwsCredentials } from "../connectors/_lib/aws-cli.ts";
import { hasAzureCredentials } from "../connectors/_lib/azure-token.ts";
import { hasUsableGcpCredentials } from "../connectors/_lib/gcp-auth.ts";
import { readBitbucketVaultCredential } from "../connectors/bitbucket-credential.ts";
import {
  CONNECTOR_VAULT_SECRET_KEYS,
  requiredSecretKeysFor,
} from "../connectors/connector-secrets-manifest.ts";
import { readConnectorSecret } from "../connectors/connector-vault.ts";
import { githubHostFromVault } from "../connectors/github-host.ts";
import {
  type MicrosoftConnectorServiceId,
  resolveMicrosoftKey,
} from "../connectors/oauth-service-sign-in.ts";
import {
  credentialsConfigured,
  type ResolvedRunCredentials,
} from "../extensions/extension-credentials.ts";
import { ENTRY_RE } from "../teamvault/team-vault-keys.ts";
import { createTeamVaultView } from "../teamvault/team-vault-view.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import type { SyncContext } from "./types.ts";

const nonBlank = (v: string | null | undefined): boolean => v != null && v.trim() !== "";

/** Phase 8 S4c: `databricks_usage` reads the Databricks connector's host and token, both needed. */
async function isDatabricksConfigured(vault: NimbusVault): Promise<boolean> {
  const values = await Promise.all(
    (["host", "token"] as const).map((k) => readConnectorSecret(vault, "databricks", k)),
  );
  return values.every(nonBlank);
}

/** Phase 8 S4b: `snowflake_usage` signs its JWT from all three key-pair keys. */
async function isSnowflakeKeyPairConfigured(vault: NimbusVault): Promise<boolean> {
  const values = await Promise.all(
    (["account", "user", "private_key"] as const).map((k) =>
      readConnectorSecret(vault, "snowflake", k),
    ),
  );
  return values.every(nonBlank);
}

/**
 * The MCP `snowflake` connector needs the account and its own token (`oauth_token` or `key_pair_jwt`); the key pair
 * `snowflake_usage` stores (S4b) also writes the account, so the any-key rule would call it configured on that alone.
 */
async function isSnowflakeMcpConfigured(vault: NimbusVault): Promise<boolean> {
  const [account, oauth, jwt] = await Promise.all(
    (["account", "oauth_token", "key_pair_jwt"] as const).map((k) =>
      readConnectorSecret(vault, "snowflake", k),
    ),
  );
  return nonBlank(account) && (nonBlank(oauth) || nonBlank(jwt));
}

/** Phase 8 S5a-4b: Flexera needs the refresh token AND the org id (the region is optional). */
async function isFlexeraConfigured(vault: NimbusVault): Promise<boolean> {
  const values = await Promise.all(
    (["refresh_token", "org_id"] as const).map((k) => readConnectorSecret(vault, "flexera", k)),
  );
  return values.every(nonBlank);
}

/** monday.com needs the token and the account it was confirmed for (user id and address). */
async function isMondayConfigured(vault: NimbusVault): Promise<boolean> {
  const values = await Promise.all(
    (["api_token", "user_id", "base_url"] as const).map((k) =>
      readConnectorSecret(vault, "monday", k),
    ),
  );
  return values.every(nonBlank);
}

/** Azure DevOps needs the token, the organization it is for and the person it belongs to. */
async function isAzureDevopsConfigured(vault: NimbusVault): Promise<boolean> {
  const values = await Promise.all(
    (["token", "org", "user_id"] as const).map((k) =>
      readConnectorSecret(vault, "azure_devops", k),
    ),
  );
  return values.every(nonBlank);
}

/** `github_actions` reads the same key `readConnectorSecret(vault, "github", "pat")` reads before any GitHub API call. */
async function isGithubPatConfigured(vault: NimbusVault): Promise<boolean> {
  const pat = await readConnectorSecret(vault, "github", "pat");
  return pat !== null && pat.trim() !== "";
}

/** `supply_chain` reads github.com only: a token of an Enterprise Server is never sent there (I70). */
async function isSupplyChainConfigured(vault: NimbusVault): Promise<boolean> {
  return (await isGithubPatConfigured(vault)) && (await githubHostFromVault(vault)) === "dotcom";
}

/** `gitlab_billing` (Phase 7 slice 8) syncs with the GitLab connector's PAT. */
async function isGitlabPatConfigured(vault: NimbusVault): Promise<boolean> {
  const pat = await readConnectorSecret(vault, "gitlab", "pat");
  return pat !== null && pat.trim() !== "";
}

/** `bitbucket_billing` (Phase 7 slice 9) syncs with the Bitbucket connector's credential (API token or old pair). */
async function isBitbucketConfigured(vault: NimbusVault): Promise<boolean> {
  return (await readBitbucketVaultCredential(vault)).kind !== "none";
}

/** `jenkins_billing` (Phase 7 slice 10) syncs with the Jenkins connector's base URL, user and token. */
export async function isJenkinsConfigured(vault: NimbusVault): Promise<boolean> {
  for (const k of ["base_url", "username", "api_token"] as const) {
    const v = await readConnectorSecret(vault, "jenkins", k);
    if (v === null || v.trim() === "") return false;
  }
  return true;
}

/** Whether any one of `keys` holds a non-blank value: the manifest rule, which `teams` reuses. */
async function hasAnyNonBlankKey(vault: NimbusVault, keys: readonly string[]): Promise<boolean> {
  for (const key of keys) {
    const value = await vault.get(key);
    if (value !== null && value.trim() !== "") {
      return true;
    }
  }
  return false;
}

/**
 * Whether there is a Microsoft sign-in `service` can use. A key another build stored is read
 * through the vault, so that `probeConnectorConfigured` sees the failed read and reports a sign-in
 * it cannot read, not a connector that was never configured.
 */
async function isMicrosoftConfigured(
  vault: NimbusVault,
  service: MicrosoftConnectorServiceId,
): Promise<boolean> {
  const key = await resolveMicrosoftKey(vault, service);
  if (key === null) return false;
  if ((await vault.probeReadable?.(key)) !== "unreadable") return true;
  return (await vault.get(key)) !== null;
}

/**
 * `teams` syncs with `ctx.accessToken()` -> `getValidMicrosoftAccessToken`, whose OAuth keys its
 * manifest entry does not list (it names only the bot keys). So it is configured by that sign-in,
 * OR by any of its own manifest keys as before.
 */
async function isTeamsConfigured(vault: NimbusVault): Promise<boolean> {
  return (
    (await isMicrosoftConfigured(vault, "teams")) ||
    hasAnyNonBlankKey(vault, CONNECTOR_VAULT_SECRET_KEYS.teams)
  );
}

/** The ids whose sync reads a team credential when pinned to one; see `isTeamEntryConfigured`. */
const TEAM_SYNC_IDS: ReadonlySet<string> = new Set(TEAM_CREDENTIAL_SYNC_CONNECTORS);

/**
 * A `TEAM_CREDENTIAL_SYNC_CONNECTORS` service (the six warehouse/BI syncables on
 * `createWarehouseListSyncable`) pinned to `[connectors.<id>] credential = "team"` drains through
 * the I19 team gate, which reads the pinned entry's keys through `createTeamVaultView` — never the
 * bare `<id>.*` keys. Not used for argocd/flux/mlflow: their team pin covers writes only, and
 * their sync reads the personal keys. Configured = the pin names a valid entry AND that entry
 * holds at least one non-blank key of the service's manifest list (the gate itself enforces the
 * full required set at run time). A pin with no entry, an invalid entry name, or an empty entry is not
 * configured; nothing here throws, so no entry or key name reaches an error.
 */
async function isTeamEntryConfigured(
  vault: NimbusVault,
  serviceId: string,
  entry: string | undefined,
): Promise<boolean> {
  if (entry === undefined || !ENTRY_RE.test(entry)) {
    return false;
  }
  const keys = requiredSecretKeysFor(serviceId);
  if (keys === undefined || keys.length === 0) {
    return false;
  }
  return hasAnyNonBlankKey(createTeamVaultView(vault, entry), keys);
}

/** `google_drive`/`gmail`/`google_meet`/`google_calendar` each resolve via the same OAuth lookup their `sync()` uses. */
function googleOAuthConfigured(
  serviceId: "google_drive" | "gmail" | "google_meet" | "google_calendar",
): (vault: NimbusVault) => Promise<boolean> {
  return async (vault) => (await resolveGoogleOAuthVaultKey(vault, serviceId)) !== null;
}

/**
 * Configured-checks for the 14 registered, non-local-only syncables whose OWN
 * `CONNECTOR_VAULT_SECRET_KEYS` entry is an empty array — so the generic "any manifest key
 * present" loop below has nothing to check — but whose `sync()` nonetheless reads a REAL vault
 * signal before doing any outbound work. Each entry here reuses (never reimplements) exactly the
 * predicate that service's own `sync()` gates on:
 *
 *  - `google_drive`/`gmail`/`google_meet`/`google_calendar`:
 *    `resolveGoogleOAuthVaultKey` — the same per-service-then-shared `google.oauth` lookup
 *    `getValidGoogleAccessToken` uses (Calendar's is per-service ONLY, `GOOGLE_OWN_KEY_ONLY_SERVICES`).
 *  - `onedrive`/`outlook`: `resolveMicrosoftKey`, the same lookup `getValidMicrosoftAccessToken`
 *    uses (the connector's own key, else the shared one from before own keys).
 *  - `github_actions`: `github.pat` — the same key `readConnectorSecret(vault, "github", "pat")`
 *    reads before any GitHub API call.
 *  - `bigquery`/`cloud_logging`/`vertex_ai`: `hasUsableGcpCredentials`, the same
 *    rule each connector's own `loadCreds` applies: (a key path OR `auth_source = "gcloud"`) AND
 *    `gcp.project_id`. `gcp.region` is optional (Vertex AI defaults it) and deliberately not checked.
 *  - `athena`/`cloudwatch`/`sagemaker`: `hasUsableAwsCredentials` — the exact usable-combination
 *    formula `_lib/aws-cli.ts`'s `awsCredentialsExtra` gates its spawn on.
 *
 * Plus ONE service whose manifest list is NOT empty but names the wrong credential for its sync:
 *
 *  - `teams`: `isTeamsConfigured` — the Microsoft sign-in (what `teams-sync.ts` actually reads,
 *    through `ctx.accessToken()` → `getValidMicrosoftAccessToken`) OR any of its manifest bot keys
 *    (`teams.bot_app_id` / `teams.bot_app_password`, which its sync never reads). Without the OAuth
 *    half, a Teams owner signed in through Microsoft read as unconfigured.
 *
 * Executed failure this closes (I29 Critical, follow-up to the manifest-key gate below): every one
 * of these 14 has an EMPTY manifest key list, so before this map existed the function below fell
 * through to "no signal, no gate" and returned `true` unconditionally — `sync/scheduler.ts`'s
 * `runJob` then ledgered an "authorized" `sync` egress row for every run even though each
 * connector's own `sync()` made ZERO outbound network calls. Proven against a real
 * `assemblePlatformServices` boot with an empty Vault: 0 network attempts, 15 fabricated rows
 * before this fix (`platform/assemble.test.ts`).
 */
const DERIVED_CONFIGURED_CHECKS: Readonly<
  Record<string, (vault: NimbusVault) => Promise<boolean>>
> = {
  google_drive: googleOAuthConfigured("google_drive"),
  gmail: googleOAuthConfigured("gmail"),
  // Retired: never configured. The entry stays, or its empty manifest list would read as configured.
  google_photos: () => Promise.resolve(false),
  google_meet: googleOAuthConfigured("google_meet"),
  google_calendar: googleOAuthConfigured("google_calendar"),
  onedrive: (vault) => isMicrosoftConfigured(vault, "onedrive"),
  outlook: (vault) => isMicrosoftConfigured(vault, "outlook"),
  teams: isTeamsConfigured,
  github_actions: isGithubPatConfigured,
  github_billing: isGithubPatConfigured,
  github_security: isGithubPatConfigured,
  supply_chain: isSupplyChainConfigured,
  gitlab_billing: isGitlabPatConfigured,
  bitbucket_billing: isBitbucketConfigured,
  jenkins_billing: isJenkinsConfigured,
  bigquery: hasUsableGcpCredentials,
  cloud_logging: hasUsableGcpCredentials,
  vertex_ai: hasUsableGcpCredentials,
  athena: hasUsableAwsCredentials,
  // Phase 7 slice 11a: configured whenever AWS credentials exist; a missing `[cost.aws]` shows as a stated gap.
  aws_billing: hasUsableAwsCredentials,
  aws_access: hasUsableAwsCredentials,
  guardduty: hasUsableAwsCredentials,
  securityhub: hasUsableAwsCredentials,
  // Phase 7 slice 12a: configured whenever the Azure service principal exists; a missing `[cost.azure]` shows as a stated gap.
  azure_billing: hasAzureCredentials,
  // Phase 7 slice 13: configured whenever GCP credentials exist; a missing `[cost.gcp]` shows as a stated gap.
  gcp_billing: hasUsableGcpCredentials,
  bigquery_jobs: hasUsableGcpCredentials,
  snowflake_usage: isSnowflakeKeyPairConfigured,
  databricks_usage: isDatabricksConfigured,
  snowflake: isSnowflakeMcpConfigured,
  flexera: isFlexeraConfigured,
  // All three: a token without the account it was confirmed for syncs nothing.
  monday: isMondayConfigured,
  azure_devops: isAzureDevopsConfigured,
  cloudwatch: hasUsableAwsCredentials,
  sagemaker: hasUsableAwsCredentials,
};

/**
 * Whether `serviceId` has at least one non-blank Vault secret among the keys
 * `connector-secrets-manifest.ts` lists for it — the same manifest `sync/fetch-host-boundary.ts`
 * uses to decide whether a service is fetchable, reused here to decide whether a scheduled sync
 * is worth running AND worth ledgering (I29 Critical 1).
 *
 * Executed failure this closes: `platform/assemble-sync-registrations.ts` registers ~90 cloud
 * syncables with NO credential gate, and each one's `sync()` short-circuits to `syncNoopResult`
 * when unconfigured — without touching the network. `sync/scheduler.ts`'s `runJob` used to append
 * a `sync` egress row unconditionally before EVERY run, so an empty Vault with N cloud connectors
 * registered produced N fabricated "authorized" rows per run, with zero outbound requests.
 *
 * A service whose OWN manifest key list is EMPTY is checked against `DERIVED_CONFIGURED_CHECKS`
 * FIRST — those 13 syncables have no manifest-listed secret of their own (an OAuth-managed
 * connector like `gmail`, or one that reuses a DIFFERENT service's credential like `bigquery`
 * reusing `gcp.*`) but their `sync()` still reads a real signal before doing any outbound work, so
 * "empty manifest key list" must not mean "no signal, no gate" for them. A service with an empty
 * manifest list and NO entry in that map (including every `LOCAL_ONLY_SYNC_SERVICES` local indexer,
 * which is never in the manifest at all, and any future connector whose manifest entry has not yet
 * grown a `DERIVED_CONFIGURED_CHECKS` entry) still returns `true` unconditionally — a known,
 * pinned-empty-by-test bound, not a silent gap (see `connector-configured.test.ts`'s
 * "no service still bypasses the gate" pin).
 *
 * For every OTHER (non-empty-key-list) service, this is deliberately permissive — ANY key
 * present, not ALL — for two reasons:
 *   1. A manifest with an EMPTY key list not covered above has no vault-derived signal to check at
 *      all, so it is treated as configured.
 *   2. Several manifests list keys that are alternates (Snowflake's OAuth-token-or-key-pair-JWT)
 *      or auxiliary/optional (`aws.profile`, `gcp.region`). Requiring every key would
 *      false-negative (skip) a connector that IS configured under an alternate credential shape.
 *      The cost of that stricter rule — a silently skipped sync — is worse than this rule's cost:
 *      still running `connector.sync()` against a partially-configured service, which each
 *      connector already handles by no-op'ing internally (see `sync/scheduler.ts`'s `runJob`,
 *      the sole caller, for why that no-op is not itself an outbound call worth gating further).
 *
 * KNOWN BOUND (deliberately deferred, not an oversight): because the rule is ANY-key-present, a
 * multi-key service is "configured" the moment ONE key is set, even when that key alone cannot
 * make an outbound request. Proven examples: `jenkins` with only `jenkins.base_url` set (no
 * username/token), `discord` with only `discord.enabled` set (no bot token), `sentry` with only
 * `sentry.org_slug` set (no auth token), and `aws` with only `aws.profile` set with a profile that
 * resolves to nothing locally — each yields `configured=true`, so the scheduler appends ONE `sync`
 * egress row per run while the connector's own `sync()` makes zero network calls, for as long as
 * that single non-credential key stays set. This residual is narrower than the pre-fix defect
 * (bounded to services that already have SOME key set, not every registered connector) and is
 * knowingly left in place rather than fixed here — closing it would mean hand-auditing which
 * subset of each multi-key manifest entry is actually credential-bearing vs. optional/alternate,
 * service by service, which is out of scope for this pass.
 */
export async function isConnectorConfigured(
  vault: NimbusVault,
  serviceId: string,
  /**
   * Maps an INDEX id to the credentials an approved extension's run grant carries. When it answers
   * for `serviceId` the grant's own credentials decide (every declared one non-blank) — for a bound
   * id (e.g. `<legacy>`) those are the legacy keys the manifest check below would read, and for an
   * unbound `ext_` id they stop the empty-manifest-list branch from answering `true` vacuously.
   */
  extensionCredentials?: (serviceId: string) => ResolvedRunCredentials | undefined,
  /**
   * The `[connectors.<id>]` credential pin (`SyncContext.credentialFor`, the same resolver the
   * warehouse syncables read). For a `TEAM_CREDENTIAL_SYNC_CONNECTORS` service pinned to
   * `credential = "team"` the pinned team entry's keys decide (`isTeamEntryConfigured`), since that
   * run never reads the bare `<id>.*` keys. Every other service (including a team-pinned
   * argocd/flux/mlflow, whose sync reads personal keys), and every caller that omits this, keeps the
   * checks below.
   */
  credentialFor?: SyncContext["credentialFor"],
): Promise<boolean> {
  const extensionCreds = extensionCredentials?.(serviceId);
  if (extensionCreds !== undefined) {
    return credentialsConfigured(vault, extensionCreds);
  }
  const pin = TEAM_SYNC_IDS.has(serviceId) ? credentialFor?.(serviceId) : undefined;
  if (pin?.credential === "team") {
    return isTeamEntryConfigured(vault, serviceId, pin.teamEntry);
  }
  const derivedCheck = Object.hasOwn(DERIVED_CONFIGURED_CHECKS, serviceId)
    ? DERIVED_CONFIGURED_CHECKS[serviceId]
    : undefined;
  if (derivedCheck !== undefined) {
    return derivedCheck(vault);
  }
  const keys = requiredSecretKeysFor(serviceId);
  if (keys === undefined || keys.length === 0) {
    return true;
  }
  return hasAnyNonBlankKey(vault, keys);
}
