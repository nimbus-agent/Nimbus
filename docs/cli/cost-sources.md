# Where cost data comes from

How to connect each bill, what is read from it and how its lines are stored. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

## GitHub billing usage (`[cost.github]`)

List the organizations whose GitHub spend you want as cost lines; nothing is fetched until you do:

```toml
[cost.github]
orgs = ["acme"]            # 0 to 20 organization names
```

Once a day the gateway reads each organization's [billing usage report](https://docs.github.com/en/rest/billing/usage) (`GET /organizations/{org}/settings/billing/usage`, the current month, plus the previous month until the 5th and on an organization's first sync) with the `github.pat` you stored for the GitHub connector, and keeps it as cost lines of source `github_billing`, provider `github`: one per day, product, SKU and repository, the net amount in US dollars. Every GitHub product the report lists becomes lines (`serviceName` is the product: Actions, Packages, storage, Codespaces, Copilot and so on), so a `[[cost.rule]]` on `repo` (for example `match = { repo = "acme/checkout" }`) puts a repository's Actions minutes under its product. A re-sync replaces exactly that month's days, so a restated day is updated and a day GitHub no longer reports is cleared.

What is and is not available (from GitHub's documentation; no live response was checked when this was written):

- **No per-workflow cost.** The report has a repository, never a workflow, so lines carry `repo` and the SKU (the runner type) only.
- **Organizations only, on GitHub's enhanced billing platform.** A personal account's Actions minutes are not in any API (the personal endpoint covers Copilot only). GitHub Enterprise Server is not supported: the endpoint is github.com's.
- **Who may read it.** The token must belong to an organization owner or billing manager. GitHub's pages disagree on the token kind (the [tutorial](https://docs.github.com/en/billing/tutorials/automate-usage-reporting) says a classic personal access token; the reference says a fine-grained token with the "Administration" organization permission (read) works); if one kind is refused, try the other.
- **When it cannot read an organization** (403 or 404, or an Enterprise Server base) it records why once per run and moves on, and every cost view's freshness shows it under `Source github_billing` as `Not synced: cannot read billing for <org>: …`. A rate-limited response waits for GitHub's limiter; a server error is retried on the next day's run. A month with any row that cannot be read is kept as it was, with a gap that says so. `connector remove github` deletes these lines too.

## OpenAI and Anthropic costs (`openai_billing`, `anthropic_billing`)

Store an organization **admin key** for either vendor and the gateway reads that organization's daily cost report once a day, keeping it as cost lines per day, model, line item and project (OpenAI) or workspace (Anthropic), in US dollars:

```bash
nimbus vault set openai_billing.admin_key       # an OpenAI organization admin key (sk-admin-...)
nimbus vault set anthropic_billing.admin_key    # an Anthropic Admin API key (sk-ant-admin01-...)
```

These are dedicated keys, kept only in the Vault and never the `openai.api_key` the embeddings use (an ordinary API key cannot read costs). **An admin key can do far more than read costs**: an OpenAI admin key can also create and delete API keys and manage members, and an Anthropic admin key can manage workspaces and keys. Nimbus uses it only for the one cost request, sent with `fetchSameOriginOnly` to `api.openai.com` or `api.anthropic.com` alone (a redirect to any other host is refused), and never shows it anywhere. `nimbus connector auth openai_billing` prints the key's name and how to set it, never its value.

What is read (from each vendor's documentation; no live response was checked when this was written):

- **OpenAI**: `GET /v1/organization/costs`, daily buckets grouped by project and line item. The project is the cost line's sub-account (`null` when the cost has no project) and the model is taken from the line item (`"gpt-…, input"`).
- **Anthropic**: the stable cost report `GET /v1/organizations/cost_report`, daily buckets grouped by workspace and description, its cent amounts converted to dollars exactly. The workspace is the sub-account (`null` is the default workspace). Priority Tier costs are not in this report, and it is not available to individual Console accounts, the claude.ai Team plan or Claude Platform on AWS (the vendor's documentation says so). The newer Analytics cost endpoint is a beta and is not used.
- **One organization per key.** There is no per-API-key or per-user detail, by design.
- A `[[cost.rule]]` on `sub_account` (for example `match = { sub_account = "proj_checkout" }`) puts a project's or workspace's AI spend under its product.

When a key cannot read its organization (an ordinary or workspace key, a missing report, a refused request) the reason appears in every cost view's freshness as `Not synced: …`; a rate-limited or failed response is retried the next day. A month is written whole or not at all: if any row of it cannot be read, the stored month is kept as it was and the gap says how many rows could not be read (an OpenAI cost with no line item is kept, under the line item `unknown`). `connector remove openai_billing` (or `anthropic_billing`) deletes that source's lines.

## GitLab compute minutes (`[cost.gitlab]`)

List the GitLab groups whose CI minutes you want as cost lines, and the price of a minute; nothing is fetched until `groups` is set:

```toml
[cost.gitlab]
groups = ["acme", "other-group/platform"]   # 0 to 50 full group paths; none inside another listed group
rate_per_minute = 0.008                     # your price of one minute; unset: the minutes are kept unpriced
currency = "USD"                            # ISO 4217, default USD
```

On a self-managed instance (a `gitlab.api_base` other than gitlab.com) you can also price each runner; GitLab.com refuses this key:

```toml
[cost.gitlab]
groups = ["platform"]
rate_per_minute = 0.008
runner_rates = { "big-linux-runner" = 0.02 } # a price per runner description; others use rate_per_minute
```

The gateway syncs once a day as source `gitlab_billing`, provider `gitlab`, with the `gitlab.pat` (and `gitlab.api_base`) you stored for the GitLab connector, for the current month, plus the previous month until the 5th and on a group's first sync. **No GitLab API returns money**, so every line carries its minutes (`consumed_quantity`, unit `minute`) and is priced at your rate. With no rate the lines are kept unpriced at 0, and every cost view says so under the source: `Unpriced: 1,240 minute (set a rate: [cost.gitlab] rate_per_minute)`. When you set or change a rate or the currency, the next sync prices the stored lines again from their minutes, with no API call. Each group is its own billing account; each project is a sub-account (on GitLab.com its stable project id, so a renamed project keeps its history, with its path as the sub-account name) and its path is the `repo`, so a `[[cost.rule]]` on `repo` or `provider = "gitlab"` puts the minutes under a product.

What is read (from GitLab's documentation; no live response was checked when this was written):

- **GitLab.com** (no `gitlab.api_base`, or `gitlab.com`): the GraphQL query `ciMinutesProjectMonthlyUsage`, each project's compute minutes for the month, with GitLab's runner cost factor already applied (the factor is "not a monetary price", GitLab's docs say). It is a month-to-date total with no per-day figure, so each daily sync stores the difference from what the month's earlier days already hold, on the day it was observed: **these minutes are observed per day, not metered per day**, and a missed sync's minutes land on the next synced day. If GitLab's total falls (a restatement), the latest earlier days are lowered, never below 0. A project moved between two of your listed groups during a month is counted in both for that month. `runner_rates` is refused here (a stated gap): the cost factor already covers the runner size.
- **A self-managed instance**: it has no usage API (the hosted-runner usage query is GitLab Dedicated only, and the runner usage queries need ClickHouse), so the sync lists each group's projects and their finished jobs (`success`, `failed`, `canceled`) and sums the jobs' `duration` per day, project and runner (a project shared into the group from another group is not listed: it is that group's; each project is keyed by its numeric id, so a rename keeps its history). These are wall-clock minutes on your own runners, priced at the runner's `runner_rates` entry or `rate_per_minute`. GitLab's docs do not state `duration`'s unit; GitLab returns seconds. A job with no runner (it never ran, or the token cannot see the runner) is not counted. At most 2,000 projects per group and 5,000 jobs per project and run; past either, the whole group's months are kept as stored with a gap (one very busy project holds back its group). An empty project listing never clears a month that already holds minutes, and a project the listing no longer shows keeps its stored minutes. Jobs are listed newest first by creation, reaching 7 days before the month, so a job created earlier that finishes inside the month is not counted. A job's line keeps its runner, so a `runner_rates` entry added later re-prices that runner's stored minutes.
- **Only over https.** The token is sent only to an `https` GitLab base (`http` only to `localhost`, `127.0.0.1` or `::1`); any other base is a stated gap and nothing is fetched.
- **Who may read it.** GitLab's reference names no role or token scope for the usage query; a group owner's token is the likely need. A refused, unknown or invisible group, a GraphQL error and a redirect to another host are shown in every cost view's freshness as `Not synced: …`; a rate-limited response waits for the shared `gitlab` limiter and a server error is retried the next day. A month with any usage row that cannot be read is kept as it was. `connector remove gitlab` deletes these lines too.

## Bitbucket Pipelines minutes (`[cost.bitbucket]`)

List the Bitbucket workspaces whose Pipelines minutes you want as cost lines, and the price of a minute; nothing is fetched until `workspaces` is set:

```toml
[cost.bitbucket]
workspaces = ["acme", "acme-labs"]   # 0 to 50 workspace slugs
rate_per_minute = 0.01               # your price of one minute; unset: the minutes are kept unpriced
currency = "USD"                     # ISO 4217, default USD
size_rates = { "2x" = 0.02 }         # a price per step size (1x 2x 4x 8x 16x 24x 32x); used only when the listing carries a size
```

The gateway syncs once a day as source `bitbucket_billing`, provider `bitbucket`, with the credential you stored for the Bitbucket connector (an Atlassian API token: `nimbus connector auth bitbucket --username <atlassian_email> --token <api_token>`; the deprecated app password pair still works), for the current month, plus the previous month until the 5th and on a workspace's first sync. **Bitbucket returns seconds, never money**, so every line carries its minutes (`consumed_quantity`, unit `minute`) and is priced at your rate. With no rate the lines are kept unpriced at 0, and every cost view says so under the source: `Unpriced: 140 minute (set a rate: [cost.bitbucket] rate_per_minute)`. When you set or change a rate or the currency, the next sync prices the stored lines again from their minutes, with no API call. Each workspace is its own billing account; each repository is a sub-account (its stable uuid, so a rename keeps its history, with `workspace/slug` as the sub-account name) and `workspace/slug` is the `repo`, so a `[[cost.rule]]` on `repo` or `provider = "bitbucket"` puts the minutes under a product.

What is read (from Atlassian's OpenAPI description; no live response was checked when this was written):

- **Repositories, then pipelines.** `GET /2.0/repositories/{workspace}` lists the repositories (100 a page, at most 20 pages), then `GET /2.0/repositories/{workspace}/{repo}/pipelines?sort=-created_on` lists each repository's pipelines newest first (at most 50 pages of 100 per repository and run), down to 7 days before the earliest month read. Each finished pipeline's `build_seconds_used` is summed per UTC day of `completed_on` and repository; an unfinished pipeline, one with unreadable seconds, and one outside the month are not counted. A pipeline seen twice (offset pages can overlap) is counted once. A pipeline created more than 7 days before the month that completes inside it is not counted.
- **Bounds.** Bitbucket has **no workspace-total endpoint**, so a repository the token cannot see is not counted. Past 2,000 repositories in a workspace, the whole workspace's months are kept as stored with a gap. Past 5,000 pipelines reached in one repository, or a refusal (401/403) on one repository's pipelines, only that repository is affected: its stored lines are kept for the months the read does not reach and one gap names it, while every other repository is still written. A server error or an answer that cannot be read is treated the same way, and the month is asked for again at each daily sync until that repository was read; after three such errors in a row the remaining repositories wait for the next sync. An empty repository listing, or a month that reads as empty although it holds minutes, never clears the stored month, and a repository the listing no longer shows (or whose pipelines Bitbucket reports as not found) keeps its stored minutes.
- **Step size and self-hosted runners are not readable.** The documented pipeline object has no step size and no runner field, so **every line is priced at `rate_per_minute`**: `size_rates` applies only if a pipeline listing itself carries a `size` (none is documented), and a pipeline on a self-hosted runner cannot be told apart, so its seconds are counted. Whether `build_seconds_used` already includes Bitbucket's step-size multiplier is unverified. A line keeps its `rate_key` (`default`, or `size:<n>x`), so a rate added later re-prices the stored minutes.
- **API tokens.** Atlassian removed app passwords on 2026-07-28. Store an API token (`nimbus connector auth bitbucket --username <atlassian_email> --token <api_token>`); a stored app password still works as a fallback, and `nimbus connector status bitbucket` shows `credential: api_token` or `credential: app_password` with a deprecation note. The email and token are sent as Basic auth, and only to `api.bitbucket.org` over https: a redirect or a `next` link to another host is a stated gap and is never followed.
- **Who may read it.** A refused, unknown or invisible workspace and a redirect to another host are shown in every cost view's freshness as `Not synced: …`; a rate-limited response waits for the shared `bitbucket` limiter and a server error is retried the next day. `connector remove bitbucket` deletes these lines too.

## Jenkins build minutes (`[cost.jenkins]`)

Add the table and the gateway reads your Jenkins builds as cost lines, with the Jenkins you already connected (`jenkins.base_url`, `jenkins.username` and `jenkins.api_token`); nothing is fetched until the table exists:

```toml
[cost.jenkins]
rate_per_minute = 0.008                                # your price of one build minute; unset: the minutes are kept unpriced
currency = "USD"                                       # ISO 4217, default USD
agent_rates = { "linux-big" = 0.02, "built-in" = 0 }   # a price per agent name (`builtOn`); "built-in" is the controller node
agent_cost = { "linux-big" = { provider = "aws", resource = "i-0abc*" } }   # price this agent from its cloud machine (below)
```

The gateway syncs once a day as source `jenkins_billing`, provider `jenkins`, for the current month, plus the previous month until the 5th and on the first sync. **Jenkins returns milliseconds, never money**, so every line carries its minutes (`consumed_quantity`, unit `minute`, `duration / 60 000`) and is priced at your rate. With no rate the lines are kept unpriced at 0, and every cost view says so under the source: `Unpriced: 140 minute (set a rate: [cost.jenkins] rate_per_minute)`. When you set or change a rate or the currency, the next sync prices the stored lines again from their minutes, with no API call. The billing account is the Jenkins base host, each job is a sub-account (its full name, `folder/job`; Jenkins has no stable job id, so a renamed job starts a new line) and also the `repo`, and the agent is the resource, so a `[[cost.rule]]` on `repo` or `provider = "jenkins"` puts the minutes under a product.

What is read (from the Jenkins remote API, <https://www.jenkins.io/doc/book/using/remote-access-api/>, and `AbstractBuild.getBuiltOnStr`, <https://javadoc.jenkins.io/hudson/model/AbstractBuild.html>; no live response was checked when this was written):

- **Jobs, then builds.** `GET <base>/api/json?tree=jobs[...]` lists the jobs, folders nested four deep in the first request (the connector's own tree), and a folder past that level is listed with its own request, so jobs at any depth are found; folders are never fetched for builds. At most 2,000 jobs (folders are not counted), past which the host's months are kept as stored with a gap). Then per job `GET <job>/api/json?tree=builds[number,timestamp,duration,builtOn,result,building]{0,200}`, then `{200,400}` and so on, newest first, down to 7 days before the earliest month read and at most 1,000 builds per job and run. `timestamp` and `duration` are milliseconds; a build is charged on the UTC day it **ended** (`timestamp + duration`). A running build, one with no duration, one with unreadable numbers and one outside the month are not counted; a build seen twice is counted once.
- **Per-job caps.** A job whose 1,000 builds do not reach back to the lookback is incomplete only for the months its read does not reach: its stored lines for those months are kept and one gap names it, while every other job is still written. A job Jenkins reports as not found keeps its stored lines; a refusal (401/403), a server error or an unreadable body on one job's builds is that job's gap (its stored lines are kept and one gap names it) and the other jobs are still written; only a 429 or a failure of the job listing itself stops the whole host. An empty job listing, or a month that reads as empty although it holds minutes, never clears the stored month.
- **Agents.** A line's rate key is `agent:<builtOn>`, or `agent:built-in` when `builtOn` is present and empty (the built-in node), so a rate added later re-prices the stored minutes. A rate in `agent_rates` wins, else `rate_per_minute`. **Pipeline (`WorkflowRun`) builds carry no `builtOn` in this API**: Jenkins names no agent for them, so they are priced at `rate_per_minute` (key `default`, resource `unknown`); per-agent rates apply to freestyle and matrix builds. There is **no `label_rates`**: a build's JSON exposes `builtOn` but no node label (labels live on the node, `/computer/<name>/api/json`), so a label rate could not be applied; the key is refused.
- **Bounds.** Wall-clock minutes, not agent-billed minutes; a deleted build is not counted; a build that started more than 7 days before the month and ended inside it is not counted; two Jenkins instances on one host (different paths) share a billing account.
- **https only.** The user and token are sent as Basic auth, only to the configured origin and only over https (http only to `localhost`, `127.0.0.1`, `[::1]`). **A plain `http` base is a stated gap before any request**: "the token is never sent over plain http; serve Jenkins over https". A redirect to another origin is a stated gap and is never followed. `connector remove jenkins` deletes these lines too.
- **Agents priced from their cloud machine (`agent_cost`).** For an agent that runs on a cloud VM you already pay for, map it: `agent_cost = { "linux-big" = { provider = "aws", resource = "i-0abc*" } }`. `provider` is `aws`, `azure` or `gcp` (a cloud cost source you have set up, `[cost.aws] export`, Azure or GCP); `resource` is a glob (`*`, `?`) on the cloud line's resource id (the FOCUS `ResourceId`) or resource name. **The money is stored once, on the cloud line.** The agent's builds are stored as minutes only (unpriced, rate key `cloud:<agent>`, tag `cloud_resource`), and no `rate_per_minute` or `agent_rates` entry prices them. Every cost view (`cost products`, `cost internal`, `cost why`, `cost rules check`, `cost report`) splits each day's machine cost at read time: a build gets `its minutes / 1440 x the day's cost`, and the rest is the machine's `idle` line (tag `idle = "true"`, so a `[[cost.rule]]` such as `match.tag.idle = "true"` can name it). When the builds' minutes exceed 1,440 (concurrent builds) the shares are `minutes / total minutes` and idle is 0. Each build's share keeps its job as `repo`, so your rules allocate it to a product; money in equals money out per currency, and the stored rows never change.
- **`agent_cost` bounds.** At most 100 agents; a day is 1,440 minutes (wall-clock, not agent-billed). A machine matched by two agents is split once, for the first agent in the table's order, and the view's notes say so. A day with no builds leaves the cloud line whole. A mapped agent's builds on a day with no matching cloud line stay as unpriced minutes and a note says so; **AWS Cost Explorer lines carry no resource id**, so only an export (which has `ResourceId`) can be matched. A change to `agent_cost` applies to a month when it is next synced (the current month, and the previous one until the 5th); removing a mapping leaves that month's stored `cloud:` minutes unpriced until then.

## AWS cost from a FOCUS export (`[cost.aws]`)

Create a FOCUS 1.0 export in your AWS account (Billing and Cost Management, Data Exports: FOCUS 1.0 with AWS columns, **CSV**, delivered to a bucket you own), then point Nimbus at its folder; nothing is fetched until `export` is set:

```toml
[cost.aws]
export = "s3://my-cost-bucket/focus"   # the prefix holds ONE export (its folder is <prefix>/<export-name>/)
cost_explorer = false                  # opt-in fallback, USD 0.01 per request; used only with no export
```

| Key | Meaning |
| --- | --- |
| `export` | `s3://bucket/prefix`: an S3 bucket name and an optional prefix, no `..`, no spaces. |
| `cost_explorer` | `true` or `false` (default `false`). Opt-in AWS Cost Explorer fallback, used ONLY when this is `true` and no `export` is set (see below). Each Cost Explorer request is billed by AWS at USD 0.01. |

The gateway syncs once a day as source `aws_billing`, provider `aws`, with the `aws.*` credentials you stored for the AWS connector (the AWS CLI must be installed). For each billing period it reads the newest manifest (`<export-name>/metadata/BILLING_PERIOD=YYYY-MM/...Manifest.json`), downloads the data files it lists (gzip is handled), and stores one line per day and grain under the file's `BillingAccountId`. A newer delivery replaces only the days its files cover; a billing account the export stops listing keeps its lines. The current month, plus the previous month until the 5th and on the first sync, are read.

Stated bounds:

- **Documentation-verified only.** The key layout and manifest fields follow AWS's Data Exports documentation; no live bucket was read.
- **CSV only.** A Parquet export is a stated gap: `the export is Parquet; recreate it as CSV`.
- **One export per prefix.** Two export names under the prefix are a gap (their lines would be added together); point `export` at one export's parent folder.
- **Whole periods only.** A file that cannot be downloaded, decoded or parsed, a row that cannot be read, an empty export or a row outside the period makes that month a gap and writes nothing; the stored month stays. Every file must sit under the configured bucket and prefix.
- **Caps.** At most 200 files, 512 MiB downloaded and 512 MiB of decoded text per period, 256 MiB per file, and 100,000 listed keys; each CLI call is stopped after 5 minutes.
- **Costs and history.** The S3 storage and request cost is yours. History starts when the export starts.
- **No export, no `cost_explorer`:** the freshness line shows `AWS cost is not configured: set [cost.aws] export, or cost_explorer = true`.
- **Re-delivered exports.** A day that an export no longer contains is not cleared (only the days a delivery covers are replaced), and the previous month is re-read only until the 5th of the month and on the first sync. A row dated after today makes its month a gap.
- **One source per provider, per day.** On each day the AWS sync has lines for, a `[cost.focus] dir` import's AWS lines of that day are set aside, and the views list how many days; days only the file covers keep its lines. The views use the sync and list the file import as set aside (`[cost] authoritative = { aws = "focus" }` chooses the file instead).

## AWS cost from Cost Explorer (`[cost.aws] cost_explorer = true`, opt-in fallback)

With no `export` and `cost_explorer = true`, the same `aws_billing` sync reads AWS Cost Explorer instead (`aws ce get-cost-and-usage`, `DAILY`, metrics `UnblendedCost`, `AmortizedCost` and `UsageQuantity`, grouped by `SERVICE` and `LINKED_ACCOUNT`). Cost Explorer is **never** called otherwise: not by default, and not when an `export` is set (the export wins; setting it later replaces the Cost Explorer lines of the days the export covers, under the same billing account, so nothing is counted twice).

**What it costs.** AWS bills **USD 0.01 per Cost Explorer API request** (<https://aws.amazon.com/aws-cost-management/pricing/>; documentation-verified, not measured on a live account). The sync runs once a day. A month normally needs one request, sometimes a few for a large account, and a run reads the current month plus the previous month until the 5th, on the first sync and while a month is still pending: expect about **1 to 4 requests a day, USD 0.01 to 0.04**. A run is capped at 10 requests per month and **20 requests in all (USD 0.20)**; past the run cap the remaining months stay pending with a stated gap. A month whose read failed for good (more than 10 pages, an unreadable reply or row) is **retried weekly** (the running month daily), so it is not billed again every day. Every run logs its Cost Explorer request count. Each call is stopped after 60 seconds and the Cost Explorer part of a run after 10 minutes. The calls that find the billing account (`organizations describe-organization`, `sts get-caller-identity`) are not Cost Explorer requests.

What is stored: a line per day, service and linked account, with `billedCost` from `UnblendedCost` and `effectiveCost` from `AmortizedCost` (currency from AWS's `Unit`). The billing account is the Organizations management account (`organizations describe-organization`, so the credentials need `organizations:DescribeOrganization`); only when AWS answers that the account is not in an organization is the account of the credentials used (`sts get-caller-identity`). Any other failure is a gap (`cannot read the Organizations management account; retrying next run`). It is the account a FOCUS export names as `BillingAccountId`, and once resolved it is kept and reused by later runs.

Stated bounds:

- **No region, resource or tag grain.** The API allows two group-bys; the lines carry the service and the linked account only, so cost by region, by resource or by tag is not available from this source (use a FOCUS export for it).
- **No usage quantity.** `UsageQuantity` is not requested: its unit differs per service, so a sum would mix unlike things.
- **Estimated months.** A month AWS marks `Estimated` is written, and it stays pending until AWS marks it final.
- **Whole months only.** An unreadable group, a page token that does not advance, an answer that covers no day of a month that holds stored lines, or more than 10 pages makes that month a gap with no write. An answer that covers days is authoritative for them, even when it lists no cost. A Cost Explorer call that fails (Cost Explorer not enabled, `ce:GetCostAndUsage` not allowed) is shown as a gap.
- **Documentation-verified only.** The request and reply shapes follow AWS's `GetCostAndUsage` reference; no live account was queried.

## Azure cost from a FOCUS export (`[cost.azure]`)

Create a Cost Management export in Azure (Cost Management, Exports: **Cost and usage details (FOCUS)**, format **CSV**, none or gzip compression, delivered to a storage container you own), then point Nimbus at it; nothing is fetched until `export` is set:

```toml
[cost.azure]
export = { account = "acmecost", container = "exports", path = "focus/monthly" }
scopes = []   # the Query API fallback: read only when no export is set
```

| Key | Meaning |
| --- | --- |
| `export.account` | The storage account name (3 to 24 lowercase letters and digits). |
| `export.container` | The blob container name. |
| `export.path` | The folder inside the container that holds the export's date-range folders: the export's storage directory plus its name (`<directory>/<export-name>`). |
| `scopes` | Cost Management scopes for the Query API fallback (at most 50): `/subscriptions/<guid>`, `/subscriptions/<guid>/resourceGroups/<name>` or `/providers/Microsoft.Billing/billingAccounts/<id>`. Read only when no `export` is set. |

The gateway syncs once a day as source `azure_billing`, provider `azure`, with the `azure.tenant_id`, `azure.client_id` and `azure.client_secret` you stored for the Azure connector. It signs in over HTTPS (OAuth client credentials; the Azure CLI is not used and the secret never appears in a command line), lists `<path>/<YYYYMMDD-YYYYMMDD>/<run-id>/`, reads each billing month's newest run that has a `manifest.json`, downloads the parts the manifest lists (gzip is handled) and stores one line per day and grain under each file's `BillingAccountId`. A newer run replaces only the days its files cover.

**The service principal needs the Storage Blob Data Reader role on the container.** A 401 or 403 shows as a gap saying so.

Stated bounds:

- **Management-group scope is not supported for FOCUS exports** (Microsoft's statement); create the export at a subscription, resource group, enrollment, billing-account or billing-profile scope. You create the export; the storage cost is yours.
- **Documentation-verified only.** The folder layout and manifest fields follow Microsoft's export documentation; no live account was read.
- **CSV only.** A Parquet export is a stated gap: `the export is Parquet; recreate it as CSV`. A run folder with no manifest yet is ignored. A date range that spans two months is not read.
- **Whole periods only.** A run is used only when ALL its parts download and parse: the newest complete run of a month is read (up to the 5 newest are tried), so an older complete run is used when a newer one is partial; a part that cannot be downloaded, decoded or parsed, a row that cannot be read, an empty export or a row outside the period makes that month a gap when no run is complete and writes nothing; the stored month stays. At most 200 files per month, 256 MiB per file (the download is streamed and cancelled past the cap), 100,000 listed blobs.
- **Monthly folders only.** A date-range folder that spans two months is not read; a month it would cover says `export folder <name> spans two months; use a monthly (month-to-date) export`.
- **Sign-in and errors.** A 401 mid-run gets a new token once and the request is sent again. A request that never reaches the account (a wrong account name) is a gap naming the account; a 5xx or 429 is retried the next run; any other 4xx is a gap.
- **No export and no scopes:** the freshness line shows `Azure cost is not configured: set [cost.azure] export, or scopes`.
- **One source per provider, per day.** On each day the Azure sync has lines for, a `[cost.focus] dir` import's Azure lines of that day are set aside (`[cost] authoritative = { azure = "focus" }` chooses the file instead).

### The Query API fallback (`scopes`, no `export`)

With no `export`, each scope in `scopes` is read from the Cost Management Query API once a day. It is on by default (it is free and only rate-limited), with the same service principal; **the service principal needs the Cost Management Reader role on each scope**, and a 401 or 403 shows as a gap saying so. A subscription, a resource group and a billing account are accepted (a leading or trailing slash is dropped); a management-group scope is not.

Stated bounds:

- **Aggregated grain only.** Lines are per day, service and resource group (billing account = the scope, sub-account = the resource group); there is no per-resource detail and no tags. Use an `export` for that.
- **Quota-limited.** The Query API allows 12 QPU per 10 seconds, 60 per minute and 600 per hour per tenant, one QPU per month of data queried (Microsoft may change this). On a 429 the gateway waits the `x-ms-ratelimit-microsoft.costmanagement-qpu-retry-after` seconds once per run, at most 30; a longer header, or a missing one (taken as 60), is not slept through. After any 429 the remaining scopes are not queried that run and stay pending for the next one. A 401 drops the token once and repeats the request.
- **Whole months only.** An unreadable row, more than 20 pages, a next-page link that leaves management.azure.com or does not advance, or an empty answer for a month that already holds lines makes that month a gap and writes nothing; that stated gap is asked again at most once a day (current month) or once a week (past month), so a month whose real total is zero settles without a daily quota cost. A missing currency column is a retry.
- **Documentation-verified only** (api-version `2026-06-01` of Microsoft's Query reference); no live tenant was read.
- **No overlapping scopes.** Scopes are lower-cased (Azure ids are case-insensitive), so two spellings of one scope are refused as a duplicate, and a scope inside another listed scope (a resource group of a listed subscription) is refused, naming both. **Do not list a subscription and the billing account that contains it:** that cannot be detected and the cost counts twice.
- **When an `export` is set, `scopes` are not read.** The first export run clears each month the earlier query wrote for its scopes (the scopes stay recorded until the export has a clean run), so switching from the query to an export does not count a month twice. Switching back does not clear the export's lines.

## GCP cost from the BigQuery billing export (`[cost.gcp]`)

Turn on Cloud Billing export to BigQuery in your Google Cloud account (Billing, Billing export: the **standard** or the **detailed** usage cost export), then name the table; nothing is queried until `export_table` is set:

```toml
[cost.gcp]
export_table = "my-project.billing.gcp_billing_export_resource_v1_01AB23_CD45EF_6789AB"   # or a list of two names
max_bytes_billed = 53687091200                                                          # default 50 GiB
```

| Key | Meaning |
| --- | --- |
| `export_table` | One `project.dataset.table` name, or two (the detailed `gcp_billing_export_resource_v1_` and the standard `gcp_billing_export_v1_` table). With two, the detailed one is read. Letters, digits, `_` and `-` only. |
| `max_bytes_billed` | The most bytes one query may scan, 1 GiB to 10 TiB (default 53687091200, 50 GiB). A larger scan fails and bills nothing; the freshness line then names this key. |

The gateway syncs once a day as source `gcp_billing`, provider `gcp`, with the `gcp.*` credentials you stored for the GCP connector (its `project_id` is the project the query runs and is billed in; the `gcloud` CLI mints the token). For each month it reads (the current month, plus the previous month until the 5th and on the first sync) it runs one query that sums cost, credits and usage per day, billing account, project, service, SKU, region, currency, unit, cost type and labels, and stores one line per group: `billedCost` and `effectiveCost` are cost plus credits, the labels are the line's tags, the usage is the quantity. Each billing account's month is replaced whole.

Stated bounds:

- **Documentation-verified only.** The REST calls and the partition rule follow Google's documentation (<https://docs.cloud.google.com/bigquery/docs/reference/rest/v2/jobs/query>, <https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/standard-usage>, <https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/detailed-usage>); no live table was read. Those pages do not state the table's partition column, so the sync reads it from the table's metadata: ingestion time filters on `_PARTITIONTIME`, a table partitioned on a DATE or TIMESTAMP column filters on that column, and any other table is filtered on `usage_start_time` alone.
- **BigQuery bills the scan.** Each query has a lower bound on the partition column (one day before the month starts; no upper bound, so a restatement row exported later is read) and `max_bytes_billed`, but it still reads the bytes of every partition from then on. A table that is not time-partitioned is scanned in full once per month read, bounded only by `max_bytes_billed`.
- **A month that fails is not rescanned daily.** A month whose billed scan fails (more than 400,000 rows, an unreadable row, a job that did not finish in time, which is cancelled, or a row count that does not match) is scanned again at most once every 7 days for a past month, and once a day for the current month; its gap says the next attempt runs a billed scan.
- **No history before the export was enabled.** The one exception is Google's backfill from the start of the previous month, once, on a multi-region (EU or US) dataset.
- **Whole months only.** An unreadable row, missing column, unfinished job after six polls, repeated page token, a row count that differs from `totalRows`, or a result longer than 400,000 rows keeps the stored month and shows a gap or retries. An empty result for a month that holds lines keeps it and shows a gap, when the table's name carries its billing account.
- **No export table:** the freshness line shows `GCP cost is not configured: set [cost.gcp] export_table to your Cloud Billing export table`.
- **One source per provider, per day.** On each day the GCP sync has lines for, a `[cost.focus] dir` import's GCP lines of that day are set aside (`[cost] authoritative = { gcp = "focus" }` chooses the file instead).
- **The FOCUS export is later.** Google's FOCUS export is in preview; reading it is a roadmap row for when it is generally available.

## `[cost.databricks]`: which dbt model, Airflow task, job, notebook or user used your Databricks DBUs

```toml
[cost.databricks]
warehouse_id = "0123456789abcdef"   # the SQL warehouse the daily statement runs on (nothing is read until set)
```

Uses the Databricks connector's `databricks.host` and `databricks.token` (no auth of its own). The host must be a public workspace URL, `https://<workspace>.cloud.databricks.com`, `.azuredatabricks.net` or `.gcp.databricks.com`, with nothing after it but an optional `/`. The token's user needs `USE CATALOG system`, `USE SCHEMA` and `SELECT` on `system.billing`, and `CAN USE` on the warehouse. Once a day, source `databricks_usage` reads, per month, `system.billing.usage` (DBUs) and `system.billing.list_prices` (the list-price estimate). Only aggregates are stored: per day, workspace, attribution key and SKU, the DBUs used and, when a list price matched, its estimate. The attribution key, in order: a dbt model (`dbt_node_id` or `dbt_model` custom tag), an Airflow task (`airflow_dag_id` and `airflow_task_id` custom tags), the job id, the notebook id, the SQL warehouse id, the user (`run_as`, else the owner), else none. Stated bounds: SQL warehouse DBUs are attributed to the warehouse, not its queries; a job is named by id; private-link, custom and sovereign-cloud hosts are not read; at most 25 MiB of result rows per month; the current month ends at today. `nimbus connector remove databricks` removes the usage lines too.

## `[cost.snowflake]`: which dbt model, Airflow task, query tag or user used your Snowflake credits

```toml
[cost.snowflake]
warehouse = "COST_WH"     # the warehouse the daily statement runs on (nothing is read until set)
role = "COST_READER"      # optional; needs the SNOWFLAKE.USAGE_VIEWER database role and USAGE on the warehouse
credit_price_usd = 3.0    # optional, above 0 and at most 100; prices the estimate only
```

First store a key pair: `nimbus connector auth snowflake --account <account identifier> --user <name> --private-key-file <path>` (an unencrypted RSA key in PEM, PKCS#8 or PKCS#1; register its public key on the user with `ALTER USER ... SET RSA_PUBLIC_KEY`). The account is your `<org>-<account>` name (`myorg-myaccount`, or `myorg.myaccount`) or an account locator (`xy12345.us-east-2.aws`). It is checked with `SELECT CURRENT_USER()` before anything is stored. Once a day, source `snowflake_usage` signs a fresh JWT and reads, per month, `SNOWFLAKE.ACCOUNT_USAGE.QUERY_ATTRIBUTION_HISTORY` and `WAREHOUSE_METERING_HISTORY`. Only aggregates are stored: per day, warehouse and attribution key, the credits used. No query text or query id. The attribution key, in order: a dbt model (`node_id` in a JSON query tag, as dbt's query-tag macros set it), an Airflow task (`dag_id` and `task_id` in a JSON tag), any other query tag (its first 100 characters), the user, else none. Each warehouse's idle credits (metered compute not attributed to a query) are their own key, `(warehouse idle: <warehouse>)`. Stated bounds: `QUERY_ATTRIBUTION_HISTORY` lags by up to a few hours and omits very short queries, and the current month ends at today 00:00 UTC; cloud-services credits are not counted; the MCP `snowflake` connector still needs its own `snowflake.oauth_token` or `snowflake.key_pair_jwt`. `nimbus connector remove snowflake_usage` deletes `snowflake.user` and `snowflake.private_key`, and `snowflake.account` unless the MCP connector still has a token.

## `[cost.bigquery]`: which dbt model, Airflow task or user ran your BigQuery queries

```toml
[cost.bigquery]
projects = ["analytics-prod"]   # 1..10 project ids
region = "us"                   # the BigQuery location of their jobs (default us)
price_per_tib = 6.25            # USD per TiB billed, for the estimate (default: the US on-demand list price)
max_bytes_billed = 53687091200  # the byte cap of each query (default 50 GiB)
```

Once a day, source `bigquery_jobs` (a companion of the GCP connector, with the same `gcp.*` credentials; the query runs in `gcp.project_id` and needs `bigquery.jobs.create` there and `bigquery.jobs.listAll` in each listed project) reads each listed project's `INFORMATION_SCHEMA.JOBS` for the month: finished query jobs only, never a script's parent (its children carry the bytes). Only aggregates are stored: per day, attribution key and pricing, the TiB billed (on demand) or slot-hours (reservation). No query text, job id or table name. The attribution key, in order: a dbt model (`node_id` label, set by dbt with `query-comment.job-label: true`; BigQuery label values cannot hold dots, so the key reads like `dbt:model_shop_orders`), an Airflow task (`airflow-dag` and `airflow-task` labels), a dbt run (`dbt_invocation_id` label), the user who ran it, else unattributed. These are quantity-only lines: they never appear in `cost products`, `cost internal`, the report or any total, because the money is already on your GCP billing lines. [`nimbus cost why`](./cost.md#nimbus-cost-why-and-nimbus-cost-rules-check) uses them. A month with an unreadable row is not written, and a failed scan is retried at most once a day for the current month and once a week for a past month, as `[cost.gcp]`. Stated bounds: BigQuery only so far (Snowflake and Databricks are slices S4b and S4c); one region for all listed projects (a project in another region returns no jobs, and `cost why` says so); no notebook or job tier (a BigQuery query is itself the job); the estimate uses the on-demand list price you set, so it can differ from the bill (discounts, editions); reservation (capacity) jobs are shown as slot-time shares and never priced; the attribution is not added to the cost series; when `[[cost.rule]]`s split one project's BigQuery cost across targets, each target shows that whole project's attribution (the heading names the project).
