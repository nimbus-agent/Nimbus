import { readBitbucketVaultCredential } from "../connectors/bitbucket-credential.ts";
import { readConnectorSecret } from "../connectors/connector-vault.ts";
import { resolveGithubBase } from "../connectors/github-api-base.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";

/**
 * Which services can serve a targeted fetch-on-miss. Deliberately a CLOSED union, not `string`:
 * adding a service here without landing its `fetchOne` implementation at the dispatch table is a
 * compile error, not a silent runtime gap.
 */
export type FetchableService =
  "github" | "gitlab" | "bitbucket" | "jenkins" | "jira" | "monday" | "azure_devops";

/**
 * Static SaaS hosts. EXACT hosts only — there is no wildcard, no suffix match and no
 * first-segment fallback.
 *
 * Explicitly NOT a first-segment or suffix guess. `agents/impact.ts` used to resolve an
 * arbitrary host like `github.evil.example` to the plausible-looking service `"github"` by
 * guessing from the host's first label — that guessing code is gone (`agents.impact` now
 * resolves a PR URL the same index-based way `agents.why` does, via `resolvePrSubject` /
 * `resolveItemByUrl` in `_lib/pr-subject.ts` / `index/resolve-by-url.ts`, neither of which
 * ever guesses a service from a hostname). A guess like that is acceptable as a hint inside a
 * generated brief and unacceptable as a gate on an outbound request that carries the user's
 * stored credentials: here a miss must mean "not fetchable", never "guess".
 *
 * This table is an INGREDIENT, not an authorization decision — it is not itself a source of
 * truth for what is fetchable. Authorization comes only from `deriveFetchHostMap`, which gates
 * every one of these hosts behind proof that its service's credential actually exists in the
 * Vault. Reading `SAAS_HOSTS` directly would authorise all three hosts against a completely
 * empty Vault.
 */
export const SAAS_HOSTS: Readonly<Record<string, FetchableService>> = Object.freeze({
  "github.com": "github",
  "gitlab.com": "gitlab",
  "bitbucket.org": "bitbucket",
  "dev.azure.com": "azure_devops",
});

/**
 * Every service this boundary can resolve, in the order the map is built. Derived from the
 * `FetchableService` union via `satisfies` rather than hand-listed, so a future service added to
 * the union without a corresponding key here is a compile error (`TS2345`/`TS2353`) instead of a
 * silent miss — matching the exhaustiveness the two `switch` statements below already get for
 * free from the union.
 */
const FETCHABLE_SERVICES = Object.keys({
  github: 0,
  gitlab: 0,
  bitbucket: 0,
  jenkins: 0,
  jira: 0,
  monday: 0,
  azure_devops: 0,
} satisfies Record<FetchableService, number>) as readonly FetchableService[];

/**
 * The Vault secret that proves a service is CONFIGURED.
 *
 * `readConnectorSecret`'s key parameter is type-checked per literal service id against
 * `connector-secrets-manifest.ts`, so this is a `switch` over the literal `FetchableService`
 * rather than a lookup table keyed generically — a lookup table's value type would widen to
 * `string` and lose that compile-time check (a typo'd key becomes a runtime null instead of a
 * compile error).
 */
async function credentialSecret(
  vault: NimbusVault,
  service: FetchableService,
): Promise<string | null> {
  switch (service) {
    case "github":
      return readConnectorSecret(vault, "github", "pat");
    case "gitlab":
      return readConnectorSecret(vault, "gitlab", "pat");
    case "bitbucket": {
      // A complete pair (API token, or the deprecated app password) or nothing: `fetchOne` needs both halves.
      const cred = await readBitbucketVaultCredential(vault);
      return cred.kind === "none" ? null : cred.secret;
    }
    case "jenkins":
      return readConnectorSecret(vault, "jenkins", "api_token");
    case "jira":
      return readConnectorSecret(vault, "jira", "api_token");
    case "monday":
      return readConnectorSecret(vault, "monday", "api_token");
    case "azure_devops":
      return readConnectorSecret(vault, "azure_devops", "token");
  }
}

/**
 * Extra Vault keys `fetchOne` reads BEYOND `credentialSecret`'s single primary key, that this
 * boundary must ALSO prove present before claiming a host — otherwise a partially-configured
 * service (e.g. `jenkins.api_token` set but `jenkins.username` absent) is claimed
 * "configured" here while `fetchOne` still declines for missing credentials with zero network
 * activity: a deterministic egress-ledger over-claim, repeatable on EVERY request (I29
 * Critical 2). Mirrors exactly the keys each connector's own `fetchOne` reads before making a
 * request — bitbucket-sync.ts / jenkins-sync.ts / jira-sync.ts's `loadJiraVaultCreds`.
 */
async function extraRequiredSecretsPresent(
  vault: NimbusVault,
  service: FetchableService,
): Promise<boolean> {
  switch (service) {
    case "jenkins": {
      const username = await readConnectorSecret(vault, "jenkins", "username");
      return username !== null && username.trim() !== "";
    }
    case "jira": {
      const email = await readConnectorSecret(vault, "jira", "email");
      return email !== null && email.trim() !== "";
    }
    case "monday": {
      const userId = await readConnectorSecret(vault, "monday", "user_id");
      return userId !== null && userId.trim() !== "";
    }
    case "azure_devops": {
      const [org, userId] = await Promise.all([
        readConnectorSecret(vault, "azure_devops", "org"),
        readConnectorSecret(vault, "azure_devops", "user_id"),
      ]);
      return (org ?? "").trim() !== "" && (userId ?? "").trim() !== "";
    }
    case "github":
    case "gitlab":
    case "bitbucket": // `credentialSecret` already proved the whole pair
      return true;
  }
}

/**
 * The Vault secret whose value carries a service's self-hosted origin, or `null` for a
 * service that has none to resolve here: `bitbucket` (SaaS only) and `github`, whose
 * `github.api_base` needs validation and is resolved by `githubSelfHostedHost` instead.
 *
 * `gitlab` uses `api_base`, NOT `base_url` — the Jenkins/Jira `base_url` convention does not
 * cover it, and a map built by scanning for `*.base_url` would silently omit self-hosted GitLab.
 * Naming the key per service (rather than pattern-matching a suffix) is what makes that a
 * decision instead of an accident.
 */
async function selfHostedOriginSecret(
  vault: NimbusVault,
  service: FetchableService,
): Promise<string | null> {
  switch (service) {
    case "gitlab":
      return readConnectorSecret(vault, "gitlab", "api_base");
    case "jenkins":
      return readConnectorSecret(vault, "jenkins", "base_url");
    case "jira":
      return readConnectorSecret(vault, "jira", "base_url");
    // The account's own address: monday.com has no host shared by every account.
    case "monday":
      return readConnectorSecret(vault, "monday", "base_url");
    case "github":
    case "bitbucket":
    // Its host is the same for every organization; which one an address names is checked by `urlIsSupported`.
    case "azure_devops":
      return null;
  }
}

/**
 * The GitHub Enterprise Server web host a configured `github.api_base` names, resolved through
 * the ONE validator (`resolveGithubBase`): absent means github.com (`{ ok: true, host: null }`),
 * valid gives the instance's `host[:port]`, and a PRESENT but invalid base is `{ ok: false }` so
 * the caller claims NO host (never github.com: the PAT beside a GHES base is an enterprise one).
 */
async function githubSelfHostedHost(
  vault: NimbusVault,
): Promise<{ readonly ok: true; readonly host: string | null } | { readonly ok: false }> {
  const resolved = resolveGithubBase(await readConnectorSecret(vault, "github", "api_base"));
  return resolved.ok ? { ok: true, host: resolved.host } : { ok: false };
}

/** The host of a URL, lowercased, or null when the value is not a usable http(s) origin. */
function hostOf(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  return parsed.host.toLowerCase();
}

/**
 * Git-remote hosts (lower-cased hostname, NO port: a remote URL's port is the clone port, not the
 * web one) that the owner's configuration adds to the built-in SaaS table in
 * `ownership/repo-remote.ts`, each mapped to a service id. Today only a configured GitHub
 * Enterprise Server, and only while github is configured with a valid `github.api_base`; a
 * missing PAT or an invalid base contributes nothing. One instance at a time, so the mapping
 * carries no host: the repo entity it produces is `github:<owner>/<name>` like github.com's.
 */
export async function configuredForgeHosts(
  vault: NimbusVault,
): Promise<ReadonlyMap<string, string>> {
  const hosts = new Map<string, string>();
  const config = await resolveServiceConfig(vault, "github");
  if (config.configured && config.selfHostedHost !== null) {
    hosts.set(new URL(`https://${config.selfHostedHost}`).hostname.toLowerCase(), "github");
  }
  return hosts;
}

/**
 * Whether `service` is actually configured in the Vault right now, and — if so — which host (if
 * any) its self-hosted origin secret resolves to.
 *
 * Absent credentials, `configured: false` — so "unknown host" and "service not configured"
 * collapse to the same fail-closed answer one level up, and the boundary is derived from the
 * machine's real configuration rather than declared in a list that can drift from it. Every path
 * that cannot prove `service` is configured (missing/blank credential, missing extra secret)
 * returns `configured: false`; a missing/malformed origin or non-http(s) scheme resolves to
 * `selfHostedHost: null` rather than throwing.
 */
async function resolveServiceConfig(
  vault: NimbusVault,
  service: FetchableService,
): Promise<
  | { readonly configured: false }
  | {
      readonly configured: true;
      readonly selfHostedHost: string | null;
      /** A second address of the same account, beside the static one. */
      readonly alsoHost?: string;
    }
> {
  const credential = await credentialSecret(vault, service);
  if (credential === null || credential.trim() === "") {
    return { configured: false };
  }
  if (!(await extraRequiredSecretsPresent(vault, service))) {
    return { configured: false };
  }

  if (service === "github") {
    const github = await githubSelfHostedHost(vault);
    return github.ok ? { configured: true, selfHostedHost: github.host } : { configured: false };
  }

  if (service === "azure_devops") {
    // The older address of the same organization; links in tickets and mails still use it.
    const org = await readConnectorSecret(vault, "azure_devops", "org");
    const alsoHost = `${(org ?? "").trim().toLowerCase()}.visualstudio.com`;
    return { configured: true, selfHostedHost: null, alsoHost };
  }

  const origin = await selfHostedOriginSecret(vault, service);
  const selfHostedHost = origin === null ? null : hostOf(origin);
  return { configured: true, selfHostedHost };
}

/**
 * Claims `host` for `service` in `map`, refusing it for both sides of a collision.
 *
 * A host can be claimed by at most one service. If two DIFFERENT services would claim the same
 * host — e.g. a pasted-wrong `jira.base_url = "https://github.com"` alongside a real
 * `github.pat` — the host is refused for BOTH rather than resolved to whichever service happened
 * to run last (`Map.set` is otherwise last-write-wins, and iteration order is an implementation
 * detail, not a security boundary). Guessing which of two claimants owns a contested host is
 * exactly the kind of guess this module refuses to make elsewhere; once a host is marked
 * ambiguous (present in `ambiguousHosts`) it stays refused even if a later service in this same
 * pass would also claim it. A service re-claiming a host it already holds (e.g. its self-hosted
 * origin secret happens to equal its own static SaaS host) is not a collision and resolves
 * normally.
 */
function claimHost(
  map: Map<string, FetchableService>,
  ambiguousHosts: Set<string>,
  host: string,
  service: FetchableService,
): void {
  if (ambiguousHosts.has(host)) {
    return;
  }
  const existing = map.get(host);
  if (existing !== undefined && existing !== service) {
    map.delete(host);
    ambiguousHosts.add(host);
    return;
  }
  map.set(host, service);
}

/**
 * Decides which hosts a single, already-confirmed-configured `service` claims, and claims each
 * via `claimHost`: every static SaaS host that maps to `service`, plus its self-hosted origin
 * host (if any).
 *
 * A self-hosted-only deployment (a validly-configured origin secret that resolves to a
 * DIFFERENT host than the public SaaS one) must not ALSO claim the public host — claiming
 * `gitlab.com` alongside a genuinely self-hosted `gitlab.api_base` would send a `gitlab.com` URL
 * to the INTERNAL instance under the internal credential (Important 2). No origin at all (the
 * common case: no self-hosted variant configured) still claims the SaaS host as before; an
 * origin that resolves to the SAME host as the SaaS one (the self-hosted secret simply points
 * back at the public instance) is not a divergence and still claims it too.
 *
 * NOTE (no behavior change here, just recording a consequence): before this skip existed, a
 * self-hosted service ALWAYS claimed its static SaaS host too, so a self-hosted GitLab and a
 * mis-pasted `jira.base_url = https://gitlab.com` would BOTH claim `gitlab.com` and collide —
 * `ambiguousHosts` refused `gitlab.com` for BOTH services. Now that a self-hosted-only
 * deployment does NOT also claim its SaaS host, that same misconfiguration no longer collides
 * with anything: `gitlab.com` resolves to `jira` alone instead of being refused for both. This is
 * bounded (jira's own `fetchOne` only accepts `/browse/KEY-N`-shaped URLs, and it still requires
 * an actual misconfiguration — a `base_url` that is not jira's own host — to reach), but it is a
 * strictly weaker collision posture than before the self-hosted skip: fewer ambiguous-host
 * refusals means fewer configuration mistakes get caught this way.
 */
function claimHostsForService(
  map: Map<string, FetchableService>,
  ambiguousHosts: Set<string>,
  service: FetchableService,
  selfHostedHost: string | null,
): void {
  for (const [host, saasService] of Object.entries(SAAS_HOSTS)) {
    if (saasService !== service) {
      continue;
    }
    if (selfHostedHost !== null && selfHostedHost !== host) {
      continue;
    }
    claimHost(map, ambiguousHosts, host, service);
  }

  if (selfHostedHost !== null) {
    claimHost(map, ambiguousHosts, selfHostedHost, service);
  }
}

/**
 * Builds the host→service map from what is ACTUALLY configured in the Vault right now.
 *
 * Per service: `resolveServiceConfig` decides whether it is configured at all (and, if so, its
 * self-hosted origin host); `claimHostsForService` then claims every host that service is
 * entitled to, with `claimHost` refusing any host two different services both claim. See those
 * functions' docs for the collision and self-hosted-skip rules.
 *
 * The Vault READS run concurrently across services — each service reads only its own keys, and
 * this runs fresh on every targeted fetch and resolve request, never cached — but the CLAIMS still
 * run one service at a time, in `FETCHABLE_SERVICES` order, so the map is identical to one built
 * from sequential reads. A read that rejects still rejects the whole derivation, never a partial
 * map: a map missing one service could authorise a host the complete one would refuse as
 * ambiguous (I29's fail-closed posture).
 */
export async function deriveFetchHostMap(
  vault: NimbusVault,
): Promise<ReadonlyMap<string, FetchableService>> {
  const map = new Map<string, FetchableService>();
  const ambiguousHosts = new Set<string>();

  const resolved = await Promise.all(
    FETCHABLE_SERVICES.map(async (service) => ({
      service,
      config: await resolveServiceConfig(vault, service),
    })),
  );
  for (const { service, config } of resolved) {
    if (!config.configured) {
      continue;
    }
    claimHostsForService(map, ambiguousHosts, service, config.selfHostedHost);
    if (config.alsoHost !== undefined) claimHost(map, ambiguousHosts, config.alsoHost, service);
  }
  return map;
}

/** Exact, case-insensitive host lookup. A miss is a refusal, never a guess. */
export function serviceForHost(
  map: ReadonlyMap<string, FetchableService>,
  host: string,
): FetchableService | null {
  return map.get(host.toLowerCase()) ?? null;
}
