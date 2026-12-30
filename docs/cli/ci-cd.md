# Deployments and delivery metrics

Delivery metrics, a scorecard for each service, a check before a deployment and a record after it. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

DORA metrics, pre-deploy checks, and post-deploy annotation — answered from the local index without an external API call. All three commands target a stable `<service-id>` you choose (e.g. `payment-service`); the underlying repo URNs (`<provider>:<owner>/<repo>`, for Azure Repos `azure_devops:<organization>/<project>/<repository>`) and PagerDuty service ids are configured per-service in `[metrics.dora.<service-id>]` / `[ci.service.<service-id>]` blocks in `nimbus.toml`.

## `nimbus metrics dora`

Compute the four DORA metrics — deployment frequency, lead time for changes, change failure rate, MTTR — for a service over a chosen window. Answered entirely from indexed deployments, PRs, and incidents.

```bash
nimbus metrics dora --service payment-service
nimbus metrics dora --service payment-service --since 30d --json
```

**Options:**

| Flag | Description |
|---|---|
| `--service <id>` | Service id (the table key in `[metrics.dora.<id>]`) (required) |
| `--since <duration>` | Window — `<n>d` or `<n>h`, e.g. `30d`, `24h` (default: `30d`) |
| `--json` | Machine-readable JSON output |

`deployment_frequency`, `lead_time` and `change_failure_rate` read one list of deployments: the ones recorded with `nimbus deploy annotate` in the service's `deploy_environments` (`success` or `failure`), plus the successful CI runs that match its deploy pattern and that no annotation describes. An annotation describes at most one run: the one with its run id (GitHub Actions, GitLab), else its address, else the nearest run of its commit at most 24 hours away. Azure Pipelines builds count for the repository they build, in Azure Repos or on GitHub; one that checks a pull request does not, and a GitHub Actions run and an Azure build of one commit at most an hour apart are one deployment. Jenkins runs carry no commit, so beside an annotation in the window the unmatched ones are left out. A failed annotated deployment counts toward the change failure rate and is not a deploy for the other two. `mixed_source` says that both kinds are in the count. Without a PagerDuty mapping, the change failure rate has a value only when the window has an annotated deployment, and keeps `no_pagerduty_mapping`, since failures that only an incident shows are missing.

Without an annotated deployment in the window, `deployment_frequency`, `lead_time` and `change_failure_rate` report `ci_not_evaluable` in place of `no_deployment_data` when every CI provider bound to the service is unevaluable (CircleCI, Bitbucket). `deployment_frequency` also carries it BESIDE a real value when only some bound providers are unevaluable, since their deploys are invisible and the count undercounts by an unknown amount. A zero deploy count with only SOME bound providers unevaluable reports `no_deployment_data`, not `ci_not_evaluable`. The gap changes no number. `lead_time` also reports `incomplete_merge_data` when a merged pull request has no recorded merge time (Bitbucket never records one), so that PR is dropped from the sample rather than silently ignored, and `pr_labels_unavailable` when `excludePrLabels` is set but a measured pull request (one that contributed a lead time) carries no labels array, so the filter could not be applied to it — in practice only GitHub rows stored before labels were indexed. GitLab and Bitbucket PRs never reach a lead time today: they record no merge commit (`approximate_lead_time`) and, for Bitbucket, no merge time (`incomplete_merge_data`). When several apply, `approximate_lead_time` outranks `incomplete_merge_data`, which outranks `mixed_source`, which outranks `pr_labels_unavailable`. A pull request is matched to the first deployment of its merge commit; a short deployed sha matches only when one merge commit in the window fits it. A failed CI run nobody annotated is not a failed deployment.

Read-only; no HITL.

---

## `nimbus stats`

Bucketed time series over the local index — the counterpart to `nimbus metrics dora`, which
returns a single scalar over one window. `nimbus stats` returns one value per bucket instead.

```bash
nimbus stats mttr --service payment-service
nimbus stats pr-merges --service payment-service --window 90d --bucket 1w --json
```

**Metrics:**

| Metric id | What it counts | Notes |
|---|---|---|
| `deployment-frequency` | deploys per bucket | wraps `nimbus metrics dora`'s calculator, unchanged — a CI run is placed by `item.modified_at` (its start), an annotated deployment by its finish time, else its start |
| `lead-time` | median lead time for changes | wraps the DORA calculator, unchanged — windows on `item.modified_at`, **last touch** for the `pr` rows it reads |
| `change-failure-rate` | share of deploys that failed or caused an incident | wraps the DORA calculator, unchanged — incidents are read by when they opened |
| `mttr` | median incident-resolution time | wraps the DORA calculator, unchanged — same `modified_at` windowing, plus DORA's `synced_at` fallback for an incident with no `opened_at_ms`; sparse buckets are common — see below |
| `pr-merges` | PRs merged, by `metadata.merged_at` | GitHub, GitLab and Azure Repos counted; Bitbucket records no merge time — see below |
| `incidents-opened` | incidents opened, by `metadata.opened_at_ms` | excludes incidents with no `opened_at_ms`, reported via an `incidents_missing_opened_at` gap |

**Options:**

| Flag | Description |
|---|---|
| `--service <id>` | Service id (the table key in `[metrics.dora.<id>]` / `[ci.service.<id>]`) (required) |
| `--window <duration>` | Total lookback — `<n>w`/`d`/`h`/`m`/`s`/`ms`, e.g. `90d` (default: `90d`) |
| `--bucket <duration>` | Bucket width, same units as `--window` (default: `1w`). A bucket under a day labels rows with the time as well as the date |
| `--json` | Machine-readable JSON output (human-readable table otherwise) |

Five things worth knowing before reading the output:

- **Only the two new counters bucket on a real event timestamp.** `pr-merges` uses
  `metadata.merged_at` and `incidents-opened` uses `metadata.opened_at_ms`. The four wrapped
  DORA metrics call the existing calculators unchanged, which also inherits their
  `item.modified_at` windowing — last touch, not event time, for the `pr` and `incident` rows
  three of them read, so a PR merged three weeks ago and commented on yesterday counts toward
  yesterday's bucket. This is the accepted cost of not maintaining a second copy of DORA's
  arithmetic; fixing it means changing `dora.ts` itself, which moves `nimbus metrics dora`
  too, and is a named follow-up.

- **Buckets are disjoint, except at a shared boundary for the four wrapped metrics.**
  `pr-merges` and `incidents-opened` window half-open (`>= start` and `< end`), so a boundary
  timestamp lands in exactly one bucket — genuinely disjoint. `deployment-frequency`,
  `lead-time`, `change-failure-rate`, and `mttr` call the DORA calculators unchanged, which
  window both bounds inclusively (`>= lower` and `<= upper`); an event landing exactly on a
  bucket boundary is therefore counted in *both* adjacent buckets for those four. Fixing it
  means changing `dora.ts` itself, the same accepted cost as the event-timestamp point above.

- **Buckets walk backward from now and are not calendar-aligned.** `--window 90d --bucket 1w`
  produces 13 buckets ending exactly at the moment you ran the command, so the newest point is
  always complete rather than truncated at the last calendar boundary. The accepted cost: the
  same command run on different days covers a different absolute span each time, so two runs
  are not directly comparable point-for-point.
- **`pr-merges` counts GitHub, GitLab and Azure Repos; Bitbucket never records a merge time.** They
  carry the `merged_at` timestamp this metric buckets on (a GitLab MR merged before
  the synced event window has none); `bitbucket-sync.ts` writes nothing, because the Bitbucket
  API records no merge time. A service bound to a GitLab or Bitbucket repo gets an
  `incomplete_merge_data` gap alongside its count; `github_only_merge_data` is no longer
  emitted (it stays in the enum for old clients); a service with no repos at all gets `no_repos`
  rather than a misleading zero.
- **A sparse bucket prints `—`, not `0`, and a caveated one prints both its number and its
  gap.** An empty bucket means "could not be computed," not "zero occurred" — the two are
  different facts, and the gap column names why. But a gap does not always mean an empty
  bucket: `mttr` is a median, so a one-week bucket holding two incidents returns a REAL median
  carrying `low_sample`. Every non-null gap is printed on its own row, and the summary line
  underneath counts caveated buckets separately from empty ones — e.g. `4 of 13 buckets had
  data (3 caveated: 3 low_sample) · 9 empty (9 low_sample)` — so a caveated number is never
  mistaken for a solid one, nor counted as missing data.

No new `nimbus.toml` section — every metric scopes through the same `[metrics.dora.<id>]` /
`[ci.service.<id>]` config `nimbus metrics dora` already reads. Read-only; no HITL.

---

## `nimbus deploy preflight`

Pre-deploy index check: counts active P1 incidents, failing CI on the target ref, and open PR conflicts. Useful as a deploy-gate step in CI.

```bash
nimbus deploy preflight --service payment-service --target-ref main
nimbus deploy preflight --service payment-service --target-ref release/v2.14 --mode block --json
```

**Options:**

| Flag | Description |
|---|---|
| `--service <id>` | Service id (required) |
| `--target-ref <ref>` | Git ref being deployed (required) |
| `--mode <warn\|block\|off>` | `warn` (default) — print findings, exit 0. `block` — exit 1 when any finding triggers the gate. `off` — skip checks |
| `--json` | Machine-readable JSON output |

**Exit codes:** `0` = ok (or `warn` mode with findings); `1` = `block` mode triggered or usage error; `2` = infrastructure failure (gateway not running, IPC error, malformed envelope).

**What a number may miss is said in words.** For a service with a repository in Azure Repos, a line beginning `Note: Azure DevOps:` stands below the output of `nimbus metrics dora`, `nimbus stats` and `nimbus deploy preflight` when its pull requests or builds could not all be read: the token lacks Code (Read) or Build (Read), the project failed, is not read or belongs to another organization, or there are more than 1,000 open pull requests. For a service whose code is on GitHub the line begins with "if", because Azure Pipelines may or may not build it. In `--json` and over HTTP it is the optional `note` of the deployment frequency, the lead time, the change failure rate, each bucket and the `failing_ci_runs` and `merge_conflicts` checks. It changes no verdict.

**CI that cannot be evaluated is a gap, never a verdict change.** Jenkins records no branch, CircleCI no pass/fail signal (an errored pipeline still counts as a failure) and Bitbucket no CI runs at all, so for a service whose CI lives there the `failing_ci_runs` check reports a `ci_not_evaluable` gap beside its count. The count and the verdict are computed exactly as before; the gap only says the zero may mean "could not be checked".

**An unknown service is refused, never answered.** If `--service <id>` matches neither `[metrics.dora.<id>]` nor `[ci.service.<id>]` in `nimbus.toml`, none of the three checks can run, so the command prints `unknown service "<id>" — configured: <ids>; add [metrics.dora.<id>] or [ci.service.<id>] to nimbus.toml` to stderr, prints no verdict and exits 2 in every `--mode` (a typo'd or renamed service id is the likeliest misconfiguration of a deploy gate). `GET /v1/preflight/deploy` answers the same refusal as a 400 `{ "error": ... }`, which the GitHub Action treats as an unreachable gateway (it fails the step unless `allow-gateway-failure` is set). `nimbus metrics dora`, `nimbus stats` and `GET /v1/metrics/dora` refuse the same way.

A first-party GitHub Action wraps `GET /v1/preflight/deploy` for use directly in workflows — see [`packages/github-actions/preflight-query/`](../../packages/github-actions/preflight-query/).

**Advisory deploy risk (Phase 17).** After the three checks the command prints a `Deploy risk (advisory)` block, and the JSON envelope (IPC and `GET /v1/preflight/deploy`) gains an OPTIONAL `risk` member: `{ level, why, factors[], advisory: true, fail_at, verdict_escalated }`. `level` is `low`, `elevated`, `high` or `unknown`, the MAXIMUM over the factors the local index could answer; when none could be answered it is `unknown`, never `low`. Each factor is `{ id, level, evidence, known }` and an unanswerable one is `unknown` with `known: false`:

| Factor | What it reads | Scoring |
|---|---|---|
| `system_state` | open PagerDuty incidents and JSM alerts bound to the service or a service it `depends_on` (fresh index only), and the latest deployment | open P1 incident on the service: `high`; any other open incident, an incident on a dependency, an open P1 or P2 alert, or a failed latest deployment in the last 24h: `elevated`; sources bound and fresh with none of those: `low`; no bound and fresh source: `unknown` |
| `change_velocity` | successful deployments in 24h and 7d against the service's own 28 days before the last week (the DORA deployment-frequency reader) | 4 or more in 24h and 4x the baseline: `high`; 2 or more in 24h and 2x, or 6 or more in 7d and 2x the baseline week: `elevated`; otherwise `low`; under 3 baseline deployments, no history, or a CI provider the index cannot judge: `unknown` |
| `oncall_coverage` | the indexed on-call shifts of the service's bound PagerDuty services (the `oncall.now` reader) | someone on call: `low`; fresh, complete shift data showing nobody: `elevated`; no binding, no shift data, no match, stale data or an incomplete service map: `unknown` (never `uncovered`) |
| `time_of_week` | the service-local weekday and time | inside a quiet day or window: `elevated`; otherwise `low` |

The block is a heads-up, not a gate: it never changes the verdict or the exit code by default. Two optional config keys in `nimbus.toml` (`[preflight.risk]`, layered like every section; a bad value falls back to its default with a warning that `nimbus config explain` shows):

```toml
[preflight.risk]
quiet_days  = ["sat", "sun"]        # whole days flagged
quiet_hours = ["fri 15:00-24:00"]   # "<day> HH:MM-HH:MM", end after start, no midnight crossing
tz          = "Europe/Berlin"       # the zone the two keys are read in; absent = the gateway machine's zone
fail_at     = "high"                # "elevated" | "high"; absent = the risk never changes the verdict
```

With `fail_at` set, a known level at or above it turns an `ok` verdict into `warn` (`risk.verdict_escalated: true`), so `--mode block` and the GitHub Action then fail it; `unknown` never trips it. Read from the local index only: no network, no model, no connector call.

Read-only; no HITL.

---

## `nimbus deploy annotate`

Record a deployment event in the local index after a deploy completes. The Gateway upserts a `deployment` item and writes one audit entry. Used by CI. A `success` in one of the service's `deploy_environments` counts toward deployment frequency, lead time and change failure rate; a `failure` counts toward the change failure rate. A CI run of the same deployment is not counted again (see [`nimbus metrics dora`](#nimbus-metrics-dora)). Annotations with the same provider and run id overwrite each other: when one run deploys two environments or two services, or a retry keeps its run id, give each a `--job-id`.

```bash
nimbus deploy annotate \
  --service payment-service \
  --sha 4a3f9c2 \
  --target-ref main \
  --env production \
  --status success \
  --started-at 1715812800000 \
  --finished-at 1715813100000 \
  --provider github-actions \
  --run-id 12345
```

**Options:**

| Flag | Description |
|---|---|
| `--service <id>` | Service id — 1..64 chars matching `[a-z0-9][a-z0-9._-]*` (required) |
| `--sha <sha>` | Deployed commit SHA — 7..64 lowercase hex chars (required) |
| `--target-ref <ref>` | Git ref deployed (required) |
| `--env <env>` | Environment (`production`, `staging`, …) — 1..32 chars matching `[a-z0-9][a-z0-9._-]*` (required) |
| `--status <s>` | One of `success`, `failure`, `cancelled`, `in_progress` (required) |
| `--started-at <ms>` | Deploy start time, unix milliseconds (required) |
| `--finished-at <ms>` | Deploy end time, unix milliseconds (optional) |
| `--provider <name>` | One of `github-actions`, `gitlab`, `jenkins`, `circleci`, `bitbucket`, `other` (default: `other`) |
| `--workflow-url <url>` | Optional pointer to the CI run URL |
| `--run-id <id>` | The CI run's id: `GITHUB_RUN_ID` on GitHub Actions, `CI_PIPELINE_ID` on GitLab, the pipeline number on CircleCI. [`nimbus oncall`](./on-call.md#nimbus-oncall) and the incident records find the deployment's CI run by it |
| `--job-id <id>` | CI job identifier within the run |
| `--json` | Machine-readable JSON output |

**HTTP write surface:** internally this routes through `POST /v1/deployments` on the local HTTP API — one of the fifteen routes on the compile-time `WRITE_ROUTE_ALLOWLIST` (invariant `I13`: allowlist + bearer auth + per-token rate limit + audit-on-rejection). Any write to a non-allowlisted route is rejected. For this route an 8 KiB body cap applies, and every rejection is recorded as a `deployment.annotation_rejected` audit row.

**Required vault key:**

| Key | Purpose |
|---|---|
| `http_api.deployment_token` | Bearer token sent with every `POST /v1/deployments`. Set with `nimbus vault set http_api.deployment_token`, which prompts for the value. Without it the HTTP write surface returns 503 (`write_surface_disabled`). |

A first-party GitHub Action wraps the endpoint for use directly in workflows — see [`packages/github-actions/annotate-action/`](../../packages/github-actions/annotate-action/).

---

## `nimbus excellence`

The eighteenth built-in agent: **how the services in scope are doing**, read from the local index only.

```bash
nimbus excellence
nimbus excellence --team @acme/payments
nimbus excellence --service checkout --since 14d --json
```

**Options:**

| Flag | Description |
|---|---|
| `--service <id>` | One declared service (`[ci.service.<id>]` or `[metrics.dora.<id>]`). A catalog-only or unknown id is refused before the brief starts. Mutually exclusive with `--team`. |
| `--team <owner>` | The services an owner owns (a `@handle`, an e-mail or a Backstage ref, as `nimbus services list --owned-by` matches it). |
| `--since <duration>` | The window in whole days, `1d` to `90d` (default `30d`). |
| `--format <markdown\|slack\|plain>` | A text transform over the brief's own Markdown. |
| `--json` | Print the typed findings instead of the brief. |

**Output (Markdown):** `# Excellence · <scope>`, then `## Services` (each with its owners and their source; a catalog-only service is marked), `## Recent change` (the top 3 by merged PRs plus deploys, then every other declared service as active, with no recorded change, or not measurable with the reason), `## DORA` (four metrics for each ranked service: the value, or `not measured` with the gap), `## Flags` (stale, fresh and not-judged counts, up to 10 stale keys, providers bound but not synced, each binding that matches no indexed flag, services that bind no flags) and `## Incidents` (open records per service from its synced sources only, `200+` past 200, and the sources not synced; `no incident bindings` for a service bound to no incident source; `no incident records yet` while the incident engine has assembled no record at all, still naming the bound sources not synced; once any record exists, a synced source with none open reads `0 open`, and records whose status could not be determined are counted beside it (`2 of unknown status`), never folded into the open count; a Monte Carlo / Bigeye pair counts when either has synced, and names the other when it is connected but has never synced).

**The security lane (Phase 12 slice 9).** `## Security`, after `## Incidents`, gives each declared service in scope its open **critical** and **high** findings from the findings store, deduplicated across scanners as `nimbus security` ranks them (suppressed and resolved findings are not counted), and the oldest open critical (the day it was first seen and its CVE, advisory id, title, package or rule). A service that binds no forge repository says so; one whose repositories have no finding of any status says `no scanner data` (the index cannot tell no scanner from a scanner that found nothing), never 0; a count names its repositories without data and the other declared services sharing its repositories. The lane is display-only. **It is filled only for the owner's local CLI** (a `cli` or `ui` connection on the local socket; the desktop app does not request this brief today): there the brief goes to the calling session alone and its synthesis uses a local model only. On HTTP, MCP and ChatOps, and on any other connection, the section reads `Security: withheld on this surface — security counts are shown only to the owner's local CLI.` and no finding is read.

**A lane that could not be computed says so, never 0.** Its failure is printed at the top of the brief and in its section (for example `recent change could not be computed: <reason>`), and a deploy count that cannot be measured reads `deploys not measured (<gap>)`. Stated bounds: the metrics lanes read declared services only (`[ci.service.<id>]` / `[metrics.dora.<id>]`; a catalog-only service is listed with its owners and nothing else, and `--service` naming one is refused); recent change counts merged PRs (GitHub and GitLab; a Bitbucket-bound service shows the `incomplete_merge_data` gap beside its merged-PR count, or `merged PRs not measured (incomplete_merge_data)` when no merge was counted) and deploys, the two integer counts, never deploys per day; DORA is computed for the top 3 (or the one `--service`); the open-incident count is per service from the incident records, reads `200+` past 200, and is replaced by `<source> not synced` when no bound incident source has synced; not on the desktop allowlist and not `nimbus fleet`-eligible (deferred: its digest extractor file is at its size cap); the 15-second target is not measured.
