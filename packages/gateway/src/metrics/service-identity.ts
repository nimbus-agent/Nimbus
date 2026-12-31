import {
  type DoraProvider,
  type ParsedDoraRepoUrn,
  providerServiceColumns,
  type ServiceConfig,
} from "./dora-config.ts";
import { indexAmbiguousBindings, reportAmbiguityIfBound } from "./service-identity/ambiguity.ts";
import {
  buildIncidentBindingIndex,
  incidentBindingClaim,
  isMonitoringAlert,
  reportBindingAmbiguity,
  stringField,
} from "./service-identity/incident-bindings.ts";
import type {
  AmbiguousBindingWarner,
  ServiceIdentityItem,
  ServiceIdentityResolution,
  ServiceIdentityResolver,
} from "./service-identity/types.ts";

export type {
  AmbiguousBindingWarner,
  AmbiguousBindingWarning,
  ServiceIdentityItem,
  ServiceIdentityResolution,
  ServiceIdentityResolver,
} from "./service-identity/types.ts";

/**
 * Matches an item's repo-shaped metadata against a `[metrics.dora.<id>]` /
 * `[ci.service.<id>]` repo URN. Mirrors `repoLikeMatchesUrn` in
 * `metrics/dora.ts` for `repo`-shaped URNs, minus that function's `project` / `jobName`
 * arms (they read `ci_run` rows, which GitLab and Jenkins write; this resolver binds
 * deployments and PRs, and no writer there records either) and its `circleci` external-id branch: this
 * resolver's item shape (`SyncContext.resolveServiceId`) carries no
 * external id, only metadata, so a circleci URN never matches here.
 */
/** The host a row's own `service` names. Any other service (Vercel) says nothing about its repo's host. */
const FORGE_OF_SERVICE: ReadonlyMap<string, DoraProvider> = new Map(
  (["github", "gitlab", "bitbucket", "azure_devops"] as const).flatMap((provider) => {
    const { ciServices, prServices } = providerServiceColumns(provider);
    return [...ciServices, ...prServices].map((s): [string, DoraProvider] => [s, provider]);
  }),
);

// lane-census: scope=deployment,incident,pr
function repoMetadataMatchesUrn(
  item: Pick<ServiceIdentityItem, "service" | "metadata">,
  urn: ParsedDoraRepoUrn,
): boolean {
  const { metadata } = item;
  const host = FORGE_OF_SERVICE.get(item.service);
  if (host !== undefined && host !== urn.provider) return false;
  switch (urn.provider) {
    case "github":
    case "bitbucket":
    case "azure_devops":
      return metadata["repo"] === urn.providerId;
    case "gitlab":
      // No deployment writer records a GitLab project id: annotated deployments bind through
      // `nimbus_service_id`; Vercel and premortem's synthetic row carry `repo`.
      return metadata["repo"] === urn.providerId;
    case "jenkins":
    // No deployment writer records a Jenkins job name (annotated deployments bind through
    // `nimbus_service_id`), so a job-name match could never fire.
    case "circleci":
      return false;
  }
}

/**
 * Vercel's git-integration deployments write `target: "production" | "preview"`
 * (`connectors/vercel-deployment-mapping.ts`). Everywhere else that speaks an
 * environment name — `ServiceConfig.deployEnvironments`, and the explicit
 * `metadata.environment` `deployment/annotate.ts` writes — uses the canonical
 * `deployEnvironments` vocabulary (default `["prod"]`), where an owner may also
 * write `"production"`. This is the one alias needed to bridge them, so it is
 * applied to the config's names as well as to the deployment's.
 */
const DEPLOY_TARGET_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  production: "prod",
});

function normalizeDeployEnvironment(raw: string): string {
  return DEPLOY_TARGET_ALIASES[raw] ?? raw;
}

/**
 * Best-effort environment signal for a deployment item: the canonical
 * `metadata.environment` (`deployment/annotate.ts`) takes precedence,
 * falling back to Vercel's `metadata.target`. `undefined` means the item
 * carries no environment signal at all.
 */
function deploymentEnvironment(meta: Record<string, unknown>): string | undefined {
  const raw = stringField(meta, "environment") ?? stringField(meta, "target");
  return raw === undefined ? undefined : normalizeDeployEnvironment(raw);
}

/**
 * I-1: a deployment with an explicit non-prod environment signal (e.g. a
 * Vercel preview, created on every push for a git-integrated project) must
 * not bind to a service identity at all — binding it would let
 * `syncTimelineEventGraph` correlate it against every incident in the
 * 2-hour window, asserting a causal "this deploy caused that incident" edge
 * for a deploy that never reached the target environment. Previews
 * numerically dominate prod deploys, so left unfiltered they drown out the
 * correlations that matter.
 *
 * Only `deployment`-typed items are gated — an `incident` (or any other
 * item type) carrying `metadata.target`/`metadata.environment` by
 * coincidence is unaffected, and always resolves `bound` once a
 * `ServiceConfig` claims it.
 *
 * F2 DECISION (no-signal case, REVISED — was fail-open): a deployment with
 * NEITHER `metadata.environment` NOR `metadata.target` now resolves
 * `excluded`, not `bound`. The prior fail-open reasoning leaned on Vercel
 * "always" writing `target` — but the Vercel connector's own description
 * (`connectors/vercel/nimbus.extension.json` in `@nimbus-dev/connectors`)
 * documents `target` as `production/staging` only (no "always present" guarantee),
 * and `vercel-deployment-mapping.ts` already treats it as possibly absent
 * (`stringField(row, "target") ?? null`). If the Vercel API ever returns
 * `target: null` for a preview deploy, fail-open would filter nothing while
 * a passing test claimed it did. An unknown environment cannot be shown to
 * be production, and a false "this deploy caused that incident" edge is
 * worse than a missing one — so no signal now means no binding. This costs
 * nothing real: `deployment/annotate.ts` (the CI path) already *requires*
 * `environment` and throws without it, and Prefect's mapper
 * (`prefect-deployment-mapping.ts`) writes no key this resolver binds on at
 * all (no `repo`/`pagerduty_service_id`/`nimbus_service_id`), so its
 * deployments never reached this function either before or after.
 */
function deploymentBindingResolution(
  item: ServiceIdentityItem,
  cfg: ServiceConfig,
): ServiceIdentityResolution {
  if (item.type !== "deployment") {
    return { kind: "bound", serviceId: cfg.serviceId };
  }
  const env = deploymentEnvironment(item.metadata);
  if (env === undefined) {
    return { kind: "excluded" };
  }
  // Both sides go through the alias: a config that says "production" means what `env` already became.
  return cfg.deployEnvironments.some((name) => normalizeDeployEnvironment(name) === env)
    ? { kind: "bound", serviceId: cfg.serviceId }
    : { kind: "excluded" };
}

/** An alert of an environment the service is not deployed to is not about the service the owner declared. */
function isOfOtherEnvironment(item: ServiceIdentityItem, cfg: ServiceConfig): boolean {
  if (!isMonitoringAlert(item)) return false;
  const nameOf = (raw: string): string => normalizeDeployEnvironment(raw.trim().toLowerCase());
  const environment = stringField(item.metadata, "environment");
  // Without the label nothing says that it is another environment.
  if (environment === undefined) return false;
  return !cfg.deployEnvironments.some((name) => nameOf(name) === nameOf(environment));
}

/** M-2: URN this candidate `ServiceConfig` matched, for the ambiguity warning. */
function matchingRepoUrnKey(item: ServiceIdentityItem, cfg: ServiceConfig): string {
  const urn = cfg.repos.find((u) => repoMetadataMatchesUrn(item, u));
  return urn === undefined ? "?" : `${urn.provider}:${urn.providerId}`;
}

/**
 * Builds a `SyncContext.resolveServiceId` resolver from the
 * `[metrics.dora.<id>]` / `[ci.service.<id>]` service-identity bindings
 * (`loadNimbusServiceConfigsFromConfigDir`, `config/nimbus-toml.ts`).
 *
 * Resolution order, first match wins:
 *   1. `metadata.nimbus_service_id` — used directly only if it names a
 *      known service (guards against a stale/foreign id passing through).
 *   2. `metadata.pagerduty_service_id` — matched against the `ServiceConfig`
 *      whose `pagerdutyServices` contains it.
 *   3. `metadata.repo` — matched against the
 *      `ServiceConfig` whose `repos` contains a matching URN.
 *   4. (Phase 10 IC2) the incident-engine binding keys, keyed on `(service, type)`: a `jira:alert`'s
 *      `tags` against `jsmAlertTags`, a monitoring alert's `alert_service` against each service id and its
 *      `alertServices` (`excluded` for another environment), a CloudWatch alarm's name against
 *      `cloudwatchAlarms`, a `sentry:error_issue`'s `project` against `sentryProjects`, and a Monte Carlo or Bigeye `data_quality_test`'s `monitoredDataModelKeys` against `dataModels` globs.
 *
 * A `deployment`-typed item additionally passes `deploymentBindingResolution`
 * against whichever `ServiceConfig` matched (I-1/F2) — a non-prod (or,
 * since F2, environment-signal-less) deployment resolves `excluded` even
 * though a config claims it, on every path.
 *
 * `onAmbiguousBinding` (M-2) fires when path 2 or 3's binding key has more
 * than one candidate `ServiceConfig` claiming it; the resolution itself
 * stays deterministic (first by `configs` iteration order, unchanged). F3:
 * the ambiguity set is computed once, in this function body, not per item —
 * so the callback fires at most once per ambiguous key for the resolver's
 * lifetime, not once per item that resolves through it. F4: it only fires
 * for a resolution that actually returned `bound`.
 *
 * Returns `{ kind: "unknown" }` when nothing in the config map claims the
 * item — the graph populator falls back to `metadata.service` for that case
 * only (today's behaviour, unchanged). `{ kind: "excluded" }` means a config
 * claimed the item but I-1/F2 excluded it: the caller must bind nothing.
 */
export function buildServiceIdentityResolver(
  configs: ReadonlyMap<string, ServiceConfig>,
  onAmbiguousBinding?: AmbiguousBindingWarner,
): ServiceIdentityResolver {
  // F3: computed once here, from `configs` alone — see `indexAmbiguousBindings`.
  const pagerdutyAmbiguity = indexAmbiguousBindings(
    configs,
    "pagerduty_service_id",
    (cfg) => cfg.pagerdutyServices,
  );
  const repoUrnAmbiguity = indexAmbiguousBindings(configs, "repo_urn", (cfg) =>
    cfg.repos.map((urn) => `${urn.provider}:${urn.providerId}`),
  );

  const bindingIndex = buildIncidentBindingIndex(configs);
  const warnedBindings = new Set<string>();

  return (item) => {
    const nimbusServiceId = stringField(item.metadata, "nimbus_service_id");
    if (nimbusServiceId !== undefined) {
      const cfg = configs.get(nimbusServiceId);
      if (cfg !== undefined) {
        return deploymentBindingResolution(item, cfg);
      }
    }

    const pagerdutyServiceId = stringField(item.metadata, "pagerduty_service_id");
    if (pagerdutyServiceId !== undefined) {
      const claimants = [...configs.values()].filter((cfg) =>
        cfg.pagerdutyServices.includes(pagerdutyServiceId),
      );
      if (claimants.length > 0) {
        const winner = claimants[0] as ServiceConfig;
        const resolution = deploymentBindingResolution(item, winner);
        reportAmbiguityIfBound(
          pagerdutyAmbiguity.get(pagerdutyServiceId),
          resolution,
          onAmbiguousBinding,
        );
        return resolution;
      }
    }

    const repoClaimants = [...configs.values()].filter((cfg) =>
      cfg.repos.some((urn) => repoMetadataMatchesUrn(item, urn)),
    );
    if (repoClaimants.length > 0) {
      const winner = repoClaimants[0] as ServiceConfig;
      const resolution = deploymentBindingResolution(item, winner);
      const urnKey = matchingRepoUrnKey(item, winner);
      reportAmbiguityIfBound(repoUrnAmbiguity.get(urnKey), resolution, onAmbiguousBinding);
      return resolution;
    }

    // 4. (IC2) the incident-engine binding keys, keyed on (service, type); only reached when nothing above
    // claimed the item, so no existing resolution changes.
    const claim = incidentBindingClaim(bindingIndex, item);
    if (claim !== null) {
      const claimants = claim.claimants.filter((cfg) => !isOfOtherEnvironment(item, cfg));
      const [winner] = claimants;
      if (winner === undefined) return { kind: "excluded" };
      reportBindingAmbiguity(
        { ...claim, claimants },
        bindingIndex,
        warnedBindings,
        onAmbiguousBinding,
      );
      return { kind: "bound", serviceId: winner.serviceId };
    }

    return { kind: "unknown" };
  };
}

/**
 * Which services claim a given repo URN, in config order.
 *
 * `serviceId` is the FIRST claimant and `candidateServiceIds` is every one of them, so a caller
 * can tell a sole claim from a contested one. Both are needed: the first-claimant pick keeps this
 * route agreeing with the binding the rest of the DORA pipeline already made for the same repo
 * (M-2 above, and `AmbiguousBindingWarning`'s `chosenServiceId`/`candidateServiceIds` pair), while
 * the full list is the only thing on the wire that says the pick was contested at all — a caller
 * about to gate a deployment on the answer cannot see the stderr warning the resolver emits.
 *
 * This is deliberately NOT a third copy of `repoMetadataMatchesUrn` / `repoLikeMatchesUrn`, and it
 * needs no refactor of either. Those two answer "does this INDEXED ITEM belong to this service",
 * matching heterogeneous item metadata (`repo` / `project` / `jobName` / an external id) against a
 * config URN. This answers a different question — "does this CONFIG URN name this service" — where
 * both sides are config vocabulary produced by the same `parseDoraRepoUrn`, so the comparison is
 * exact and provider-specific metadata rules never enter. That is also why `circleci` resolves
 * here while `repoMetadataMatchesUrn` returns `false` for it: that arm is `false` because an
 * indexed item carries no external id, which is a fact about items, not about URNs.
 */
export type RepoUrnResolution = {
  readonly serviceId: string | null;
  readonly candidateServiceIds: readonly string[];
};

export function resolveServicesByRepoUrn(
  configs: ReadonlyMap<string, ServiceConfig>,
  query: ParsedDoraRepoUrn,
): RepoUrnResolution {
  const claimants: string[] = [];
  for (const cfg of configs.values()) {
    // `some`, so a config naming the same repo twice is one claimant, not two.
    if (cfg.repos.some((u) => u.provider === query.provider && u.providerId === query.providerId)) {
      claimants.push(cfg.serviceId);
    }
  }
  return { serviceId: claimants[0] ?? null, candidateServiceIds: claimants };
}
