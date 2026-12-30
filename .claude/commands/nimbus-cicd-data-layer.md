---
name: nimbus-cicd-data-layer
description: >
  Phase 5 T4 CI/CD data layer: the four DORA calculators (deployment frequency, lead
  time, change failure rate, MTTR), the pre-deploy preflight check, the post-deploy
  annotation pipeline, the `[metrics.dora.<id>]` + `[ci.service.<id>]` nimbus.toml
  schema, URN-based repo + PagerDuty binding, the OpenAPI surface (`/v1/metrics/dora`,
  `/v1/preflight/deploy`, `POST /v1/deployments`), and `packages/github-actions/`. Use
  when adding a DORA metric / preflight check / deployment provider, changing the DORA
  calculators, modifying `ServiceConfig`, wiring a CI integration that feeds the index,
  counting P1 incidents (`severity_p1_aliases`), or asking why `nimbus metrics dora`
  returns nulls / a deploy is missing from `deployment_frequency`. Consult before any
  change under `packages/gateway/src/{metrics,preflight,deployment}/`.
---

# Nimbus CI/CD Data Layer (Phase 5 T4)

## Why This Skill Exists

Phase 5 T4 introduced three connected systems: DORA metric calculators that read the local index, a pre-deploy check that returns three structured counts, and a post-deploy annotation pipeline that lets CI feed back into the index over a narrow HTTP write surface. Together they let a CI job answer "is it safe to deploy?" and then record what happened, all without an external SaaS metrics store.

The pieces are deliberately separated:

- **Calculators only read.** They take the database, a `ServiceConfig` and a window and return envelopes; they write nothing and call no network.
- **RPC handlers are thin wrappers.** They parse, hand off to a calculator, format the response.
- **HTTP routes are dispatched via I13** — see the `nimbus-http-write-surface` skill for the write-side discipline.
- **GitHub Actions are thin client wrappers.** They call the HTTP API; they contain no calculation logic.

Adding a new metric or check means writing a read-only calculator and wiring it; do not let business logic leak into the RPC handler or the GitHub Action.

## Where It Lives

| Area | File | Role |
|---|---|---|
| **DORA calculators** | [`packages/gateway/src/metrics/dora.ts`](../../packages/gateway/src/metrics/dora.ts) | Four read-only functions: `deploymentFrequency`, `leadTimeForChanges`, `changeFailureRate`, `mttr`, written in `metrics/dora/` (`deploys.ts`, `lead-time.ts`, `incident-metrics.ts`) and exported here. Each returns a `{ value, unit, sample, gap }` envelope |
| | [`packages/gateway/src/metrics/dora-config.ts`](../../packages/gateway/src/metrics/dora-config.ts) | `ServiceConfig` type, URN parser, provider-prefix → `service` column map |
| **Bucketed series** | [`packages/gateway/src/metrics/stats.ts`](../../packages/gateway/src/metrics/stats.ts) | `nimbus stats`' six-metric registry: four entries wrap the DORA calculators unchanged (`wrapDora` binds the bucket's END to `nowMs` and its WIDTH to `sinceMs` — never the bucket's absolute start), two are native counters (`pr-merges` on `metadata.merged_at`, `incidents-opened` on `metadata.opened_at_ms`). Wire shape is snake_case (`start_ms`/`end_ms`/`bucket_ms`), matching `metrics.dora` |
| | [`packages/gateway/src/metrics/stats-buckets.ts`](../../packages/gateway/src/metrics/stats-buckets.ts) | Pure bucket splitter: disjoint buckets walking BACKWARD from the request time, oldest bucket absorbs the remainder, `MAX_BUCKETS` guard |
| **Preflight** | [`packages/gateway/src/preflight/preflight.ts`](../../packages/gateway/src/preflight/preflight.ts) | Reads the index (`computeDeployPreflight(db, cfg, ...)`): counts active P1 incidents, failing CI on target ref, open PR conflicts. Returns `DeployPreflightResult` envelope |
| **Deploy-risk advisor** | [`packages/gateway/src/preflight/deploy-risk.ts`](../../packages/gateway/src/preflight/deploy-risk.ts), [`config/preflight-risk-toml.ts`](../../packages/gateway/src/config/preflight-risk-toml.ts) | Phase 17. OPTIONAL `risk` member of the envelope: four factors (`system_state`, `change_velocity`, `oncall_coverage`, `time_of_week`), each `{ id, level, evidence, known }`; level = max of the KNOWN factors, `unknown` when none (never `low`); scoring in ONE table `RISK_SCORING`. Advisory: changes `verdict` only under `[preflight.risk] fail_at`. Reuses `deploymentFrequency`, `queryOncallNow`, `buildServiceIdentityResolver`; never write a second reader |
| **Deployment annotation** | [`packages/gateway/src/deployment/annotate.ts`](../../packages/gateway/src/deployment/annotate.ts) | Pure validator + index upsert (one `item` row + one `deployment_items` shadow row + one audit entry) |
| | [`packages/gateway/src/deployment/external-id.ts`](../../packages/gateway/src/deployment/external-id.ts) | Stable `external_id` derivation: `<provider>:run-<run>:job-<job>`, without a job id `<provider>:run-<run>`, without a run id `<service>:<env>:<sha>` |
| | [`packages/gateway/src/deployment/types.ts`](../../packages/gateway/src/deployment/types.ts) | Shared `DeploymentAnnotateInput` / `DeploymentAnnotateResult` types |
| **RPC** | [`packages/gateway/src/ipc/metrics-rpc.ts`](../../packages/gateway/src/ipc/metrics-rpc.ts) | `metrics.dora` + `metrics.stats` handlers |
| | [`packages/gateway/src/ipc/preflight-rpc.ts`](../../packages/gateway/src/ipc/preflight-rpc.ts) | `deploy.preflight` handler |
| | [`packages/gateway/src/ipc/deployment-rpc.ts`](../../packages/gateway/src/ipc/deployment-rpc.ts) | Internal `deployment.annotate` handler (NOT in renderer allowlist) |
| **HTTP surface** | [`packages/gateway/openapi/v1.yaml`](../../packages/gateway/openapi/v1.yaml) | OpenAPI schema for `/v1/metrics/dora`, `/v1/preflight/deploy`, `POST /v1/deployments` |
| **CLI** | [`packages/cli/src/commands/metrics.ts`](../../packages/cli/src/commands/metrics.ts) | `nimbus metrics dora` |
| | [`packages/cli/src/commands/stats.ts`](../../packages/cli/src/commands/stats.ts) | `nimbus stats <metric> --service <id>` — the bucketed counterpart |
| | [`packages/cli/src/commands/deploy.ts`](../../packages/cli/src/commands/deploy.ts) | `nimbus deploy preflight` |
| | [`packages/cli/src/commands/deploy-annotate.ts`](../../packages/cli/src/commands/deploy-annotate.ts) | `nimbus deploy annotate` |
| **First-party Actions** | [`packages/github-actions/preflight-query/`](../../packages/github-actions/preflight-query/) | Wraps `GET /v1/preflight/deploy` |
| | [`packages/github-actions/annotate-action/`](../../packages/github-actions/annotate-action/) | Wraps `POST /v1/deployments` |

## Service Configuration

The `<service-id>` chosen by the user (e.g. `payment-service`) is the table key for both `[metrics.dora.<id>]` and `[ci.service.<id>]` blocks. The format is enforced separately at each surface:

- **DORA / preflight CLI:** accept any non-empty string (TOML key validity is the only constraint).
- **`deploy annotate` CLI + HTTP body:** 1..64 chars matching `/^[a-z0-9][a-z0-9._-]*$/`. No colons, no slashes — distinct from URN format.

Repos and PagerDuty services bind to the service id via URNs in the config block:

```toml
[metrics.dora.payment-service]
repos = ["github:acme/payment-service", "github:acme/payment-service-infra"]
pagerduty_services = ["PSVC123", "PSVC456"]
deploy_workflow_pattern = "^Deploy"
incident_window_minutes = 60
exclude_pr_labels = ["dependabot", "docs"]
deploy_environments = ["production"]
# Phase 10 IC2 (all optional): bind other systems' items to this service
jsm_alert_tags = ["payments"]
alert_services = ["payments-api"]   # what monitoring alerts (Prometheus, Grafana, Datadog) call it, besides its id
cloudwatch_alarms = ["payments-*"]   # CloudWatch alarms by name; only a linked one opens an incident record
sentry_projects = ["payments-api"]
data_models = ["analytics.payments.*"]
depends_on = ["ledger"]
```

`ServiceConfig` carries these as `jsmAlertTags`, `alertServices`, `cloudwatchAlarms`, `sentryProjects`, `dataModels` and `dependsOn` (spread `NO_INCIDENT_BINDINGS` in a literal); `buildServiceIdentityResolver` binds a `jira:alert`, a monitoring alert (`prometheus:alert`, `grafana:alert`, `datadog:alert`; `excluded` for an environment the service is not deployed to), a CloudWatch alarm (`cloudwatch:alert`, by its name), a Sentry error issue and a Monte Carlo or Bigeye test through them as a fourth step after the existing three.

The provider prefix (`github:`, `gitlab:`, `bitbucket:`, `azure_devops:`, `jenkins:`, `circleci:`) maps to `service` column values via `providerServiceColumns` in `dora-config.ts`. Adding a new provider means adding the `DoraProvider` literal, a `KNOWN_PROVIDERS` entry and a `providerServiceColumns` case.

`severity_p1_aliases` (added in T4 wrap-up, 2026-05-16) is org-wide in `[pagerduty]`:

```toml
[pagerduty]
severity_p1_aliases = ["sev1", "sev-1", "critical"]
```

The set is lowercased + deduplicated at load and copied onto every materialized `ServiceConfig`. An empty default preserves the pre-existing strict `severity = 'P1'` filter — adding aliases is opt-in.

## DORA Calculators

Each calculator has this shape:

```typescript
function deploymentFrequency(
  db: Database,
  cfg: ServiceConfig,
  nowMs: number,
  sinceMs: number, // the window's width
): DoraMetricValue;
```

The envelope shape is uniform across all four metrics:

| Field | Meaning |
|---|---|
| `value` | The metric value, or `null` if `sample` is too small to compute |
| `unit` | Human-readable unit string (e.g. `"deploys_per_day"`, `"seconds_median"`, `"ratio"`) |
| `sample` | Number of inputs the metric was computed from |
| `gap` | A reason code or `null` (e.g. `"no_deployment_data"`); some, such as `"low_sample"`, can come with a value |

The three deploy metrics read ONE list, `selectDeployments` in `metrics/dora/deploys.ts`: counted annotations plus the matching CI runs no annotation describes (run id, then address, then commit within 24 hours, each rule over all annotations before the next). Do not add a second selector. Azure Pipelines (`azure_devops`) builds code in Azure Repos and on GitHub: `forgeOf` in `dora-config.ts` says which forge a row's `repo` belongs to, `metrics/dora/rollouts.ts` joins its build with GitHub Actions' run of the same commit within an hour, and a build with `reason` `pullRequest` is no deployment. `agents/_lib/azure-gaps.ts` `azureRepoNote` words the `note` of a number whose builds or pull requests could not all be read.

MTTR's resolution time is the PagerDuty incident's own `resolved_at_ms` (`last_status_change_at`, since IC2), never `modified_at`; a resolved row without it is dropped and reported as `incomplete_resolution_data`.

Adding a fifth metric: add a fifth read-only function with the same envelope shape, extend `DoraMetricsResult.metrics` (`metrics/dora/types.ts`) and `computeDoraMetrics`, and update the CLI renderer.

## Preflight

```typescript
function computeDeployPreflight(
  db: Database,
  cfg: ServiceConfig,
  targetRef: string,
  nowMs: number,
  maxFindings: number,
  riskOptions?: DeployRiskOptions,
): DeployPreflightResult;
```

It reads the index itself (`packages/gateway/src/preflight/preflight.ts`: `selectActiveP1Incidents`, `selectFailingCiRuns`, `selectMergeConflicts`), over the unified `item` table with the provider→service-column map, filtered by the service's repo set and the optional `severity_p1_aliases`. The optional advisory `risk` block is computed only when the caller passes `riskOptions`.

Verdict is `ok` if all three counts are zero, `warn` otherwise (or when a set `[preflight.risk] fail_at` level is reached). The CLI's `--mode block` flag flips a `warn` verdict into exit code 1; the calculator itself does not know about modes.

That rule is for a service the gateway could actually evaluate. An **unknown service** — an id in
neither `[metrics.dora.<id>]` nor `[ci.service.<id>]` — never reaches `computeDeployPreflight` at
all: `ipc/preflight-rpc.ts`'s `unconfiguredEnvelope` answers it with `verdict: "warn"`, zero counts
and `gap: "unknown_service"` on all three checks, so `--mode block` blocks. It returned `ok` until
F24a. **Do not "simplify" that back to `ok` on the grounds that the counts are zero** — zero counts
there mean nothing was checked. And do not close it by adding a third `verdict` value: the
first-party Action's `safeVerdict` coerces any value it does not recognise, so a new verdict would
arrive at an already-published Action as `ok`.

## Deployment Annotation

`annotateDeployment` validates the input, derives the `external_id` (from the run and job ids; `<service>:<env>:<sha>` when no run id was sent, so two services deployed by one run need a job id each), and writes three rows in one transaction via `dbRun` (invariant I14):

1. An `item` row with `type = 'deployment'`, `external_id` from the helper, `metadata` JSON containing `nimbus_service_id`, ref, status, durations, workflow URL.
2. A `deployment_items` shadow row (V28) with structured columns for fast DORA queries.
3. One audit entry — `actionType = 'deployment.annotated'`, `hitlStatus = 'not_required'`.

Since Phase 10 IC2 the annotated deployment also reaches the relationship graph at annotation time (`deployment/graph-annotated.ts` calls `syncGraphFromIndexedItem`), so its `deployed` / `built_by` edges exist without a re-graph. Read what a deployment shipped and what built it only through `agents/_lib/deployment-links.ts`: `deployment_items.ci_run_external_id` is always NULL, and a deployment may carry a short sha.

The conflict resolution is `ON CONFLICT(service, external_id) DO UPDATE` so retries are idempotent. The `is_new` flag in the response tells the caller whether the row was created or updated.

`dora_eligible` is `true` when `environment` is in the service's `deploy_environments` list and the status is `success` or `failure` (a failure counts toward the change failure rate) — non-prod deploys are recorded but excluded from DORA metric inputs.

## Adding a New Provider — Checklist

When adding a new CI provider (e.g. `azure-pipelines`):

- [ ] Add the literal to `DoraProvider` in `dora-config.ts` and to `DeploymentProvider` in `deployment/types.ts`.
- [ ] Add the provider to `KNOWN_PROVIDERS` and its `service` columns to `providerServiceColumns`.
- [ ] Add the literal to `PROVIDER_VALUES` in `deploy-annotate.ts`.
- [ ] Add a unit test in `dora.test.ts` that exercises a deployment from the new provider.
- [ ] If the provider needs a connector, follow the `nimbus-connector-authoring` skill.
- [ ] If the provider needs a first-party GitHub Action equivalent, add it under `packages/github-actions/<name>-action/`.

## Adding a New DORA Metric — Checklist

- [ ] Author a read-only function in `metrics/dora.ts` returning the standard `{ value, unit, sample, gap }` envelope.
- [ ] Add the new metric key to `DoraMetricsResult.metrics` (`metrics/dora/types.ts`) and `computeDoraMetrics`.
- [ ] Update the CLI pretty-print renderer in `metrics.ts` to show the new card.
- [ ] Update [`packages/gateway/openapi/v1.yaml`](../../packages/gateway/openapi/v1.yaml) — the `DoraEnvelope` schema. **Failing to do this fails `bun run audit:openapi-drift`** (CI gate from T4 PR 1).
- [ ] Update [`docs/cli/ci-cd.md`](../../docs/cli/ci-cd.md).
- [ ] Add a unit test covering the new metric in `dora.test.ts`; coverage gate is `bun run test:coverage:metrics` (≥80%).

## Adding a New Preflight Check — Checklist

- [ ] Add the check to the `DeployPreflightResult.checks` shape.
- [ ] Run the SQL in `preflight/preflight.ts`, beside the `select*` readers.
- [ ] Decide whether a non-zero count flips verdict from `ok` → `warn`. If yes, that's a single new clause in the verdict computation.
- [ ] Update the CLI renderer in `deploy.ts` for both pretty and `--json` output.
- [ ] Update OpenAPI schema (the gate will catch you if not).
- [ ] Add coverage in `preflight.test.ts`; gate is `bun run test:coverage:preflight` (≥80%).

## Anti-Patterns

| Anti-pattern | Why it's bad | What to do instead |
|---|---|---|
| Putting writes or HTTP fetches in a calculator | Calculators are reused by tests, multiple RPC paths, and (someday) a Grafana scraper. Side effects in the calculator kill all three | Keep the calculator read-only; its only I/O is reading the index |
| Hardcoding `severity = 'P1'` in a new preflight or DORA query | The org-wide `severity_p1_aliases` list is the canonical source. New queries must read it from the materialized `ServiceConfig` | Pass the alias list through; default to the strict P1 filter when the set is empty |
| Adding a new HTTP write route directly in `http-server.ts` for "deployment.cancel" | Bypasses I13 entirely | Follow the `nimbus-http-write-surface` skill: add to `WRITE_ROUTE_ALLOWLIST`, update the count assertion, route through `dispatchWriteRoute` |
| Letting the GitHub Action contain calculation logic | The Action is a thin HTTP client. Logic in the Action means you have two implementations to keep in sync, and shell logic is worse than TS | Put the logic in the gateway calculator; the Action just POSTs |
| Building a new "deploy" calculator that calls `connector-sync` to refresh data first | Calculators are read-only and synchronous. Refreshing is a sync-scheduler concern; if the user wants fresher data they run `nimbus connector sync <name>` first | Document the freshness expectation in the metric's `gap` field |
| Returning `value: 0` when the sample is empty instead of `value: null` + `gap: "no_deployment_data"` | Confuses "zero deploys" (legitimate signal) with "no data" (operational gap) | Always use `null` + `gap` for unknowable; reserve `0` for measured-as-zero |
| Adding a per-route bearer-token vault key (e.g. `http_api.preflight_token`) | `http_api.deployment_token` already covers the deploy and admin-policy routes; more tokens multiply the rotation burden | Use the existing `http_api.deployment_token`. If finer-grained auth is genuinely needed, that's a discrete design discussion, not an implementation detail |

## Testing

Coverage gates:

| Subsystem | Bun script | Threshold |
|---|---|---|
| DORA calculators + IPC | `bun run test:coverage:metrics` | ≥80% |
| Preflight calculator + IPC + HTTP + github-sync `mergeable` enrichment | `bun run test:coverage:preflight` | ≥80% |
| Post-deploy annotation calculator + HTTP write surface | `bun run test:coverage:deployment` | ≥80% |

All three are part of `bun run test:ci`. A new calculator without a corresponding unit test fails CI on the relevant gate before any feature is reviewed.

## See Also

- `nimbus-http-write-surface` skill — for the I13 discipline that the `POST /v1/deployments` route follows
- `nimbus-ipc` skill — for the RPC handler conventions (`metrics.*`, `deploy.*`, `deployment.*`)
- `nimbus-commands` skill — for the CLI invocation, vault key, and coverage-gate names
- `nimbus-architecture` skill — for the unified `item` table model and the V28 `deployment_items` shadow
- [`docs/cli/ci-cd.md`](../../docs/cli/ci-cd.md) — user-facing CLI documentation
- [`docs/SECURITY.md`](../../docs/SECURITY.md) §"IPC Surface" — boundary description for the HTTP write surface
