# Subsystem 2: The MCP Connector Mesh

Part of [Nimbus Architecture](../architecture.md).

All external communication — local filesystem or any cloud API — flows through an MCP server. The Engine acts as an MCP client; it never calls cloud APIs directly. This constraint is load-bearing: it makes every connector independently replaceable, every tool call auditable, and every new integration addable without touching the engine.

## Credential Flow

Credentials are never present in the Engine or the local index, and cross IPC only on a proven connection. The flow is:

1. Vault Manager retrieves the credential for a connector from the OS keystore when the connector is first used, not at Gateway startup.
2. The credential is injected as an environment variable when the MCP server child process is spawned.
3. The MCP server process holds the credential in memory for the duration of its session.
4. The Engine calls the MCP server's tools over stdio — it sees only tool results, never credentials.

Because a child reads its credentials at spawn only, and every use pushes its idle timeout back, a credential change has to retire the running child. After a successful `connector.auth` or `connector.adoptLocalAuth`, after an approved `vault.set` or `vault.delete` of a connector's key, and after `connector.remove`, `sign-in-restart.ts` `retireChildrenFor` passes every service the credential covers to the mesh's `restartServices`. `meshSlotOf` (`mesh/listing-table.ts`) names the slot each one runs in: its own, the Google or Microsoft bundle, its owner's for a companion, or the **phase 3 bundle** (one MCP client for some forty connectors: iac, the flag providers, the clouds' cost tools…). Each slot's child is detached at once, finishes its calls in progress (at most 10 minutes) and is then disconnected; the next use starts it from the Vault, so `nimbus connector auth iac --enable` takes effect at the next use. GitHub and Jira also retire theirs when a write throws midway. A spawner claims its slot before it reads the Vault (`claimSlot`) and installs nothing when the slot was retired meanwhile (`occupySlot`), so a start in progress cannot bring the old credential back. A refused call retires nothing; a token refresh is not a sign-in and retires nothing; Obsidian has no credential.

**The progress of a running sync.** `sync/run-progress.ts` keeps one record per running service in memory: start, items saved, last activity and, while a request waits for its turn, until when. A run writes to it through its context (`observedContext`): every call of the context is a sign of life, an item counts when its batch is committed, and `ProviderRateLimiter.observedBy` reports the waits. A targeted fetch gets no such context. "Queued" is not stored but read off the queue (`sync/scheduler/progress-view.ts`), so a paused or removed service cannot keep it. `connector.status` and `connector.listStatus` add the numbers as `progress`; it holds no title, address or error text. `connector.sync` with `wait: false` answers `accepted: true` once the run is queued.

**A new credential restarts what waited for it.** After `connector.auth`, `connector.adoptLocalAuth` or `vault.set` has stored a credential, `sync/restart-after-sign-in.ts` clears each covered connector that is not paused and is stopped (`error`), in `backoff`, parked `unauthenticated` or skipped as not configured, and makes it due now (or at the end of a rate limit still in force). A run still going at that moment used the old credential: `SyncScheduler.credentialReplaced` marks it, so that if it fails, or finds no credential, only its telemetry is written. `error` and `degraded` health stay until a good run.

## Connector Registry

```typescript
// packages/gateway/src/connectors/registry.ts
// Simplified illustration — see lazy-mesh/ for the actual lazy initialization pattern.
import { MCPClient } from "@mastra/mcp";

export async function buildConnectorMesh(vault: NimbusVault): Promise<MCPClient> {
  return new MCPClient({
    servers: {
      google_drive: {
        command: "bunx",
        args: ["@modelcontextprotocol/server-gdrive"],
        // Credential injected at spawn time; never visible to the Engine
        env: { GDRIVE_CREDENTIALS: await vault.get("google.oauth.credentials") },
      },
      github: {
        command: "bunx",
        args: ["nimbus-mcp-github"],
        env: { GITHUB_TOKEN: await vault.get("github.pat") },
      },
      jenkins: {
        command: "bunx",
        args: ["nimbus-mcp-jenkins"],
        env: {
          JENKINS_URL:   await vault.get("jenkins.url"),
          JENKINS_TOKEN: await vault.get("jenkins.api_token"),
        },
      },
      aws: {
        command: "bunx",
        args: ["nimbus-mcp-aws"],
        env: {
          AWS_ACCESS_KEY_ID:     await vault.get("aws.access_key_id"),
          AWS_SECRET_ACCESS_KEY: await vault.get("aws.secret_access_key"),
          AWS_REGION:            await vault.get("aws.region"),
        },
      },
      pagerduty: {
        command: "bunx",
        args: ["nimbus-mcp-pagerduty"],
        env: { PD_TOKEN: await vault.get("pagerduty.api_token") },
      },
      // … all other connectors follow the same pattern
    },
  });
}
```

> **Implementation note:** The actual Gateway uses `packages/gateway/src/connectors/lazy-mesh/`, which spawns MCP servers on first use and shuts them down after 5 minutes of idle. Listing a connector's tools and calling one count as use, and the time starts at the end of a call. A sync does not count: the built-in syncs read their service themselves and never touch the MCP server (`syncNeedsNoChild` in `sync/types.ts`). Phase 3 groups AWS, Azure, GCP, IaC, Grafana, Sentry, New Relic, and Datadog into one multi-server MCP client when matching vault keys are present. Kubernetes and PagerDuty use dedicated clients. The mesh's per-connector `ensure…Running` methods start a server on first use.

## GitHub dependency-bot PRs and filesystem `code_import` (Phase 12 slice 6, 2026-12-15)

**Watched repos.** `SyncContext` has no config reader, so the GitHub sync reads its repositories through a sync capability: `githubWatchedRepos()` in [`sync/repo-file-capabilities.ts`](../../packages/gateway/src/sync/repo-file-capabilities.ts) returns `{ repos, dropped }`. It joins the `metadata.repos` URNs of the projected `service` items (declared `[ci.service.*]` / `[metrics.dora.*]` services), the `metadata.repos` of Backstage `Component` items, and `[github] watch_repos` read through `configDir` by [`config/nimbus-toml/github.ts`](../../packages/gateway/src/config/nimbus-toml/github.ts) (single- or multi-line array; `owner/repo` or `github:owner/repo`; an entry that is not a valid GitHub repository is skipped with one stderr warning per distinct config text). Entries are validated with `isValidRepoId("github", …)`, de-duplicated case-insensitively, sorted, and capped at 50 (`GITHUB_WATCHED_REPOS_CAP`; the rest are `dropped`, and the pass warns on each sync). A gitlab URN is refused. The list names repositories only; every request goes to the one REST root the Vault's `github.api_base` resolves (github.com or the Enterprise Server), through `fetchSameOriginOnly`, so a config entry never widens the token's reach to another host.

**The bot-PR pass.** [`connectors/github-bot-prs.ts`](../../packages/gateway/src/connectors/github-bot-prs.ts) runs last in `runSnapshotsAndReviews`, after the snapshot searches and the review pass, and returns its per-repo state in the sync cursor tail (`botPrs`, `[repo, lastRunMs, lastAttemptMs]`; [`connectors/github-sync-cursor.ts`](../../packages/gateway/src/connectors/github-sync-cursor.ts) holds the codec, which clamps decoded times to `[0, now]`). A repo is due 60 minutes after its last attempt (a completed run also records one); never-tried repos go first, ties rotate by the hour. Per repo and bot the search is `repo:<r> is:pr is:open author:app/<bot>` plus `… is:closed … closed:>=<365 days ago>` on the first run, and `… updated:>=<last run − 10 minutes>` after, sorted by `updated` descending, at most 3 pages of 100 per search (a first run has two searches per bot, so up to 600 PRs per bot per repo; later runs 300). A capped run still advances, so hits past the newest 300 of a search are not read again unless the PR changes. A run that cannot complete (a non-ok page, `incomplete_results`, a bad body, a limiter miss after its first search) records only `lastAttemptMs`, so a repo that always fails cannot starve the others. A new repo starts only while fewer than 6 search requests have been used in the tick, and a started run finishes its own pages: at most 17 search requests a tick. Open PRs get a detail fetch (`head.sha`, the real head ref) when `head_sha` is missing or the hit's `updated_at` is newer than `head_sha_updated_at_ms`, at most 5 per repo and 10 per tick, in an order rotated by the hour (as the repos are) so PRs that always fail cannot hold all five slots; failed (non-ok, another PR's number) and left-over PRs set the repo's `lastRunMs` to the oldest one's `updated_at` (never earlier than now − 365 days), so the next hourly run's window includes them. Closed and merged PRs are not detail-fetched. Every request takes `ctx.rateLimiter.tryAcquire("github")` first, never `acquire`; a miss before a run's first search ends the pass with nothing recorded. Each request and its body read race a ref'd 30-second timer (`SNAPSHOT_FETCH_TIMEOUT_MS`, the snapshot searches' deadline and pattern, `requestTimeoutMs` in tests); a timeout throws, records the repo's attempt and ends the pass. A rate-limit response is penalised and thrown: a 429 through the existing `throwGithubRateLimitErrorIfApplicable`, a 403 through `throwIfGithub403IsRateLimit` (in `github-rest-support.ts`) when it has `x-ratelimit-remaining: 0`, `retry-after` or a body whose first 4 KiB say "rate limit" (GitHub's secondary limit can carry neither header); the repos finished before it keep their advance. Any other 403 (a GHES host with rate limiting off, SAML, an IP allowlist) is the repo's own failure, so it backs off an hour instead of penalising the shared limiter every tick. Detail needs are keyed by PR number (the newest hit wins), so a PR that moves between pages mid-run is fetched once.

**What a bot PR stores.** Hits are written through `upsertPr` (`github-sync/pr-row.ts`; injected, to avoid an import cycle) with an `extra` map narrowed to `BOT_PR_KEYS`: `bot_pr`, `bot_pr_kind` (`maintenance` only), `dependency_bumps` (up to 100 of `{ bot, ecosystem, package, from, to, manifest_path, source_repo_url }`), `head_sha`, `head_sha_updated_at_ms` (written together: a detail whose `updated_at` does not parse writes the time as `null`, never leaving the previous SHA's time beside a new SHA). A key written as `null` is dropped, so a stale bump list never survives an edited body. The item id is built from the hit's `repository_url` exactly as the snapshot writer does, so a PR the user is also involved in is one item; `PR_CARRIED_CONTRACT_KEYS` carries the five keys through the events, review and detail writers. The parser ([`github-bot-pr-parse.ts`](../../packages/gateway/src/connectors/github-bot-pr-parse.ts), with `-renovate` and `-shared`) reads the Dependabot "Bumps" / "Updates" lines and Renovate's table (and a few title forms: requirement, module and docker-tag), ends versions at markup, keeps them as written, and stores `source_repo_url` only as `https://github.com/<owner>/<repo>`; `ecosystem` is `null` when the bot does not name one in its map. Bounds: body read up to 64 KiB, title 1000 characters, package names 214, versions 128, manifest paths 256; a bump whose package or version holds a control, format or bidi character is dropped; a Renovate title-only parse has `from: null`. Bot PRs are excluded from `selectPrEnrichCandidates`, so they never spend the user's own PR enrichment budget; that exclusion's `$.bot_pr` read is a `census-blind` entry in the lane census (the writer reaches `upsertPr` through a parameter). `github-sync.ts` also now stores a search hit with `pull_request.merged_at` as merged, and marks it `merged_from_search` (it has no merge commit); `prLeadTime` in `metrics/dora/lead-time.ts` skips such a row, as it did while the hit read as unmerged, so the user's own merged snapshot hits never turn an exact service `approximate_lead_time` (a `by-design` lane-census entry). **Readers.** `CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.bot_pr') IS NULL ELSE 1 END` leaves bot PRs out of `selectPrEnrichCandidates`, DORA lead time (`leadTimeForChanges`), the stats merges series (`prMerges` in `metrics/stats.ts`), the pre-mortem's `repoPrDurations` and the expert's `subPrAuthored`; each read is a `census-blind` entry in `scripts/structure-audit/lane-census/exemptions-bot-pr.ts`. Search, `ask`, item counts and every other PR reader include bot PRs. **For slice 7:** merged and closed history PRs come only from search hits, so they carry no `head_sha` or `branch` and cannot be matched to Actions runs; `code_import.repoRoot` is the configured filesystem root, not a repository, so scoping imports to a bot PR's repository or its owners needs per-file resolution.

**File search by name.** `nimbus ask` finds files by name without any index: [`files/name-search.ts`](../../packages/gateway/src/files/name-search.ts) walks the configured folders' listings in process (never a file's contents, no link followed below a folder, four limits), and [`engine/run-ask/file-search.ts`](../../packages/gateway/src/engine/run-ask/file-search.ts) writes the answer itself, so no found name reaches a model and the turn is not saved. It is not a connector call: no executor, no egress row. It is offered by the session's kind (`FILE_SEARCH_OFFER_BY_KIND`, `cli` only).

**Filesystem `code_import`.** [`connectors/filesystem-v2-imports.ts`](../../packages/gateway/src/connectors/filesystem-v2-imports.ts) emits one `filesystem` / `code_import` item per JS/TS and Python file under a `codeIndex` root (id `imp:<rootKey>:<relPath>`, metadata `{ repoRoot, file, modules }`; the file listing and symbol extraction moved to [`filesystem-v2-code-files.ts`](../../packages/gateway/src/connectors/filesystem-v2-code-files.ts)). Modules are the top-level package names: relative, schemed (`node:`, `bun:`, `npm:`, `jsr:`, `https:`), Node core (Node 24's list) and non-npm-syntax specifiers are dropped. The pass is bounded to `code_max_files` files per root (2,000 by default, at most 5,000; in walk order; a file past that is not indexed and leaves the index at the next complete prune), directories 10 levels deep, the first 256,000 characters of a file, and 200 modules per file, skips files whose mtime is unchanged (`importMtimes` in the cursor), and does not parse comments or strings. Pruning is per root: after a root's walk completes without a read error, one `replaceItemSet("code_import", keep, { externalIdPrefix: "imp:<rootKey>:" })` removes its stale ids (`REPLACE_ITEM_SET_TYPES` lists `filesystem: ["code_import"]`); a root that is missing, unreadable, removed from config or switched to `codeIndex = false` is never pruned, and a file edited to import nothing during an incomplete walk is re-read the next tick. **`code_symbol` rows** ([`connectors/filesystem-v2-symbols.ts`](../../packages/gateway/src/connectors/filesystem-v2-symbols.ts), id `sym:<rootKey>:<relPath>:<name>:<kind>`, the first `code_max_files` files of a root) hold the exported JS/TS names and, through the line scanner in [`filesystem-v2-code-symbols.ts`](../../packages/gateway/src/connectors/filesystem-v2-code-symbols.ts), the public Python and Go declarations. The scanner blanks strings and comments, then matches declarations at the start of a line; an item stores only a name, kind, line and excerpt, so no parser is bundled. Its items also carry `line`, the declaration itself, which `why` prefers to `excerptStartLine`. One run sends at most `BLAME_FILES_PER_RUN` (300) files to `git blame` over all roots; a file past that records no mtime, stays in the walked list and keeps its rows. The rows are pruned in two halves, both narrowed to the root's `sym:<rootKey>:` prefix and matched on metadata `file` rather than a bare id prefix: a file the pass re-reads keeps exactly its current symbols (`replaceItemSet` with `metadataIn` on its `file`), and after a walk that read every directory the rows whose `file` the walk no longer lists are deleted (`metadataNotIn` over the walked files); `REPLACE_ITEM_SET_TYPES` lists `filesystem: ["code_import", "code_symbol"]`. A walk that hit an unreadable directory skips the root-wide sweep (a file it re-read is still replaced); a missing root or a root removed from config prunes nothing; a file that failed to read is still listed, so it keeps its rows. `replaceItemSetRows` applies `externalIdPrefix` in its SQL (a range on `external_id`, then `substr(external_id, 1, length(?))`) as well as in JS, so a per-file prune loads only that file's rows.

## Self-hosted GitHub (GitHub Enterprise Server, 2026-11-07)

GitHub is the one connector with a SaaS default and an optional self-hosted override that is validated: the optional Vault key `github.api_base` (`CONNECTOR_VAULT_SECRET_KEYS.github`) connects the `github` and `github_actions` services, which share the `mesh:github` slot and the one `github.pat`, to ONE Enterprise Server at a time. The service id stays `github`; an indexed item's id (`<owner>/<repo>#<n>`) carries no host, so a second instance at once would need a host-qualified id and a second service id and is not built.

- **One validator.** `connectors/github-api-base.ts`: `normaliseGithubApiBase` (https only; no credentials, query or fragment; path empty or `/api/v3`; host canonicalised first, then refused if github.com, api.github.com, `*.ghe.com`, an IPv6 literal, loopback or `*.localhost`, `0.0.0.0/8` or link-local; RFC 1918 allowed; fixed reasons that never echo the value) and `resolveGithubBase`, where an ABSENT base is github.com, a valid one is the instance, and a PRESENT but invalid one FAILS CLOSED (`ok: false`). Every site uses `resolveGithubBase`; none falls back to api.github.com.
- **Writer.** `connectorAuthGithub` (the only writer of the key; a `gh` adoption calls the same handler) validates before the probe, probes the instance, stores the PAT and the base (or deletes the base on a re-auth without one), clears both sync cursors when the base changed (never the indexed items), and calls `restartGithub()` in a `finally`.
- **Spawn.** `ensureGithubMcp` hands both children `GITHUB_API_BASE_URL` (only for an instance, through `extensionProcessEnv`) and merges the instance `host[:port]` into each manifest's network additively (`manifestWithConfiguredHost`); an invalid stored base means no spawn. The mesh snapshots the spawned host (`githubInstance()`) for the consent preview.
- **Gateway fetches.** The credential probe, sync, targeted fetch, PR-file pass and Actions run fetches use `fetchSameOriginOnly` (`redirect: "manual"`, same-origin hops only, at most three, the followed hop's body cancelled) against the resolved REST root. Every loop that turns indexed rows into requests (PR enrichment, PR files, Actions repositories, CircleCI's GitHub repository list) selects its candidates filtered by the current instance's web origin (`webOriginUrlLikePattern`), so a row from another instance never produces a request.
- **Host-keyed lookups.** `sync/fetch-host-boundary.ts` claims the instance's web host for `github` (and not github.com) while a base is stored and claims no host for an invalid one, so `resolve`'s `fetchable` and `POST /v1/items/fetch` follow it; `httpOriginFor` stays `null` for github (https only). `configuredForgeHosts` feeds `parseRemoteUrl` / `resolveRepoRemote` (an optional host map), so an Enterprise Server clone gets a `tracks_remote` edge and `resolve-file` finds it; `engine/run-ask.ts`'s repo-context query matches the repo slug on any host for `github` rows.
- **Display.** `connector.status` adds `instance` (host only) for `github` and `github_actions`; the typed write preview adds `Instance: <host>` after `Credential:` through the existing preview-credential resolver (`connectors/connector-writes/preview-credential.ts`), so no `ToolExecutor` constructor position moves. The instance is a fresh Vault read at prompt time on both doors (the executor's `refreshPreviewInstance`; `buildActDeps` before the accept-time prompt), with the pinned team entry's keyspace for a team credential, and a present but invalid base refuses before any prompt; the base can still change between approval and dispatch (the spawn re-validates but does not compare it with the prompted host). Every reader that sends the PAT (sync, targeted fetch, GitHub Actions sync, the spawn) reads the base, then the PAT, then the base again (`readGithubCredentialPair`) and makes no request or spawn when the two base reads differ: every writer of the pair writes the PAT last (the personal `connector auth github` and a github team entry's `teamvault.put`, which deletes the PAT, then writes the validated base or deletes a stale one when the put carries none, then writes the PAT, and refuses a base without a PAT), so a PAT read beside an unchanged base belongs to that base, except across two complete re-auths that restore the same base inside one read (a stated bound).
- **Bounds.** The egress ledger records `github` for either host (destination is the service id, I29); the Actions job-log tool can fail where the instance keeps logs on a blob host the sandbox does not list; a team-vault entry may carry its OWN optional `github.api_base` (absent means github.com; a team entry cannot name github.com, the validator refuses it), the team PAT goes only to the host its own entry names (a present but invalid team base fails closed: no spawn, and the write is refused before any prompt), and a team write's prompt names the TEAM entry's instance, never the owner's; with a GHES configured, a github.com checkout and a GHES repository of the same owner/name share one `repo` entity (ownership edges only; no credential or host effect); a literal host check does not stop DNS rebinding. No invariant was added or retired: I15, I29 and I53 gained stated bounds.

## Connector Tool Contract

Connectors have no minimum tool surface. Most offer read tools (`list`, `get`, `search` or their own names). Write tools are gated.

## DevOps and Infrastructure Connectors

### Source Control (GitHub, GitLab, Bitbucket)

| Tool | HITL Required | Indexed Item Type |
|---|---|---|
| `repo.list` / `repo.get` | No | — |
| `pr.list` / `pr.get` | No | `pr` |
| `issue.list` / `issue.get` | No | `issue` |
| `pr.merge` | **Always** | — |
| `pr.close` | **Always** | — |
| `repo.branch.delete` | **Always** | — |
| `repo.tag.create` | **Always** | — |

PRs and issues are indexed with a title, a URL, `repo`, `number` and `state`; a PR also has its head `branch` and open and merge times where the sync learns them. Author and other keys differ by provider.

### CI/CD (Jenkins, GitHub Actions, CircleCI, GitLab CI)

| Tool | HITL Required | Indexed Item Type |
|---|---|---|
| `pipeline.list` / `pipeline.get` | No | `ci_run` |
| `pipeline.getLogs` | No | — |
| `pipeline.trigger` | **Always** | — |
| `pipeline.cancel` | **Always** | — |
| `pipeline.rerun` | **Always** | — |

Runs carry shared keys (`conclusion`, `branch`, `repo`, `workflow_name`, `head_sha`) where the provider supplies them, beside each provider's own (`connectors/ci-run-meta.ts`).

### Cloud Infrastructure (AWS, Azure, GCP)

| Tool | HITL Required | Indexed Item Type |
|---|---|---|
| `infra.resource.list` / `infra.resource.get` | No | per kind: `lambda_function`, `subscription`, `project` |
| `infra.metrics.query` | No | — |
| `infra.deployment.list` | No | — |
| `infra.apply` | **Always** | — |
| `infra.destroy` | **Always** | — |
| `cloud.resource.scale` | **Always** | — |
| `cloud.resource.stop` | **Always** | — |
| `k8s.apply` / `k8s.delete` | **Always** | — |
| `k8s.rollout.restart` | **Always** | — |

Each kind has its own small metadata, such as a function's `arn` and `name`.

### Monitoring and Incidents (Datadog, Grafana, PagerDuty, Prometheus, Sentry, New Relic)

| Tool | HITL Required | Indexed Item Type |
|---|---|---|
| `alert.list` / `alert.get` | No | `alert` |
| `incident.list` / `incident.get` | No | `incident` |
| `metrics.query` | No | — |
| `alert.acknowledge` | **Always** | — |
| `alert.silence` | **Always** | — |
| `incident.escalate` | **Always** | — |
| `incident.resolve` | **Always** | — |

Item types and metadata differ by service (Datadog `monitor` and `alert`, PagerDuty `incident`, Sentry `error_issue`, Jira Service Management, Prometheus, Grafana and CloudWatch `alert`). Cross-service correlation (alert → deployment → PR → commit) is performed by the Memory Layer's hybrid search over indexed items from multiple connectors.

### Data Warehouse, Orchestration, BI & ML (Phase 6 Slice 7 — shipped)

Warehouse, orchestration, BI, and ML/MLOps connectors are live (Snowflake, Tableau, Looker, Power BI, Monte Carlo, Bigeye, dbt, Metabase, Databricks, MLflow, Airflow, Prefect, Dagster, …; see [`CHANGELOG.md`](../CHANGELOG.md) for delivery dates). The **architectural boundary** they hold is the load-bearing fact here:

> **Metadata-only boundary.** These connectors ingest schema definitions (DDL), column tags, job/run status, run history, and query plans — **never row data, binary extracts, or result sets**. There is no code path in any connector that fetches them, and a contract test asserts the absence of row-fetch tools on each connector's MCP surface (see the [Security threat-to-mitigation table](./security-model.md#threat-to-mitigation-table)). The same boundary applies to the Phase 5 local data-file profiler (Parquet / CSV / JSONL / ORC under `[[filesystem.roots]]`): it reads footers, header rows, and line counts to derive column names, types, and row-count estimates — it never reads row groups, samples rows, or captures cell values.

They introduce these item types. Their write tools are HITL-gated: the connector write action types — warehouse/BI (`snowflake.tag.set`, `snowflake.comment.set`, `tableau.datasource.refresh`, `tableau.workbook.refresh`, `looker.datagroup.trigger`, `looker.schedule.run_once`, `powerbi.dataset.refresh`, `powerbi.dataflow.refresh`, `montecarlo.incident.acknowledge`, `montecarlo.incident.resolve`, `bigeye.issue.acknowledge`, `bigeye.issue.resolve`) and GitOps/ML (`argocd.app.sync`, `argocd.app.rollback`, `flux.kustomization.reconcile`, `flux.helmrelease.reconcile`, `mlflow.model.promote`, `mlflow.model.transition_stage`) — are live in the frozen HITL set (I2) — see `HITL_REQUIRED_BACKING` in `engine/executor/hitl-required.ts` and the rows in `connectors/connector-writes/` (these 18 are the `transport: "write"` rows; `connectors/connector-write-registry.ts` derives `CONNECTOR_WRITES` from them):

| Item type | Source domain | Key indexed fields |
|---|---|---|
| `data_model` | warehouse schemas + local-file profiler | `dataModelKey` (Snowflake, Looker) or `relativePath` and `format` (local files); `columns` and `rowCountEstimate` where known (footer/line-count, never row contents) |
| `data_pipeline` | Databricks jobs (Airflow DAGs are `dag`, dbt and Dagster jobs `job`, Prefect deployments `deployment`) | `job_id`, `name`, `schedule_cron`, `latest_run_status`, `latest_run_started_at`, `latest_run_duration_ms` |
| `airflow:dag_run` / `dagster:job_run` / `prefect:flow_run` | orchestration RUNS (the Data Incident Brief's DAG-run input; no migration) | `run_id`, `parent_item_id` (the DAG, job or deployment item), `state`, `outcome` (`failed`, `success`, `running`, `other`), `start_ms`, `end_ms`, `duration_ms`, `failed_tasks` (at most 20 names) and `failed_task_count`, `trigger`. Metadata only: never a log, an error message, a run configuration or a parameter. Fetched by the same syncs as the DAG, job and deployment rows, as a best-effort second pass (Airflow `GET /api/v1/dags/~/dagRuns` and the failed `taskInstances`, Dagster `runsOrError`, Prefect `POST /flow_runs/filter` and `/task_runs/filter`) over the last 7 days, 5 pages at most, and never embedded (`EMBEDDING_EXCLUDED_TYPES`) |
| `dashboard` | BI & visualisation | per provider: `upstreamDataModelKeys`, `folder`, `author`, `extractRefreshStatus`, `workspace` (Tableau, Looker, Power BI); ids and names elsewhere |
| `ml_model` / `data_quality_test` | ML/MLOps + DQ | a model: `name`, `latest_stage`, `latest_status`; a test or monitor: `monitoredDataModelKeys` and, per provider, `status`, `severity` or `slaStatus` |

Cross-stack lineage (Tableau → Looker view → dbt model → Snowflake table → Airflow DAG → PR) resolves via the Memory Layer's hybrid search plus `traverseGraph` over `derived_from` / `upstream_refs` / `monitors` relations. Per-tool surfaces and phase sequencing live in [`roadmap.md` § Planned](../roadmap.md#planned).

### Meetings (Zoom — Phase 5 Tier 1 PR-2 + PR-3)

| Tool | HITL Required | Indexed Item Type |
|---|---|---|
| `zoom_list` / `zoom_get` / `zoom_search` | No | `zoom:meeting` |
| `zoom_recordings_list` / `zoom_transcript_get` | No | `zoom:transcript` |

Zoom meetings are indexed via `GET /v2/users/me/meetings?type=scheduled` (next-page-token walk, `MAX_PAGES=20`). Auth: 3-legged OAuth (PKCE + Basic-header client-secret) via the provider registry (`zoom.oauth` vault key); rotating refresh tokens handled by the single-flight lock. Fixed sandbox hosts: `api.zoom.us` + `zoom.us` (I15). Env vars: `NIMBUS_OAUTH_ZOOM_CLIENT_ID` + `NIMBUS_OAUTH_ZOOM_CLIENT_SECRET`.

`zoom:meeting` items are indexed with: `meeting_id`, `uuid`, `host_id`, `topic`, `type`, `start_time`, `duration_min`, `timezone`, `agenda`, `join_url`, `created_at`. `external_id = String(<meeting_id>)` (numeric); `canonical_url` = `join_url`; `modifiedAt` = `created_at` (NOT `start_time` — future meeting dates corrupt recency queries). Sparse-structured: NOT added to `PROSE_HEAVY_TYPES` (local MiniLM, 384-dim). `hitlRequired: []`.

`zoom:transcript` items (PR-3) are indexed from cloud-recording AI transcripts via `GET /v2/users/me/recordings` (token-paginated, ≤1-month-windowed walk; the `nimbus-zoom1:` cursor gains a `lastRecordingsTo` ISO-8601 field — first sync backfills 30 days, incremental cycles cover one ≤30-day window). For each meeting's `recording_files[]` entry with `file_type === "TRANSCRIPT"`, a skip-if-exists check on `external_id = <meeting_uuid>:<recording_file_id>` (transcript immutability) avoids re-downloading; on miss the VTT is fetched via an `Authorization: Bearer` header (never a URL token, never logged) and reduced to plaintext, stored as `transcript_text` in metadata. The recordings walk also upserts each meeting's `zoom:meeting` row (dedupe under the same `external_id`) so past recorded meetings missed by the `type=scheduled` filter still get indexed. A 429 mid-walk is a graceful break (cursor not advanced; cheap replay). `zoom:transcript` IS added to `PROSE_HEAVY_TYPES` (prose-heavy / OpenAI 1536-dim in hybrid mode; MiniLM-only fallback when `openai.api_key` is absent). Same OAuth grant as PR-2 — no re-consent. `hitlRequired: []`.

## Delta Sync

```typescript
interface Syncable {          // abridged; `sync/types.ts`
  serviceId: string;
  defaultIntervalMs: number;
  sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult>;
}

interface SyncResult {
  cursor: string | null;
  itemsUpserted: number;
  itemsDeleted: number;
  hasMore?: boolean;          // true → re-queue immediately without waiting for syncInterval
  nextSyncAt?: number;        // the connector's own next time (epoch ms); wins over the interval and over hasMore
}
```

**A failed main request is a failed run.** A connector whose first request is refused, or answered with something it cannot read, throws `SyncRequestFailedError` (built only in `sync/request-failed.ts`, so the message carries no URL, stderr or body). The scheduler keeps the cursor and `last_sync_at`, records the message, and runs the connector again after its interval, however often it has failed: the scheduler status is `backoff`, never `error`, while the health state goes to `degraded` and then `error`. One notification is shown at the fifth failure in a row. Discord reads its servers in rounds that can take several runs: a round is judged at its end, has failed when it read no channel and met a failure, and then stores the start of the next round (`roundFailed`), so the next run does not ask only the last channels again.

Any other failure (no answer at all, or an error inside the sync) is retried sooner, further apart each time, and the fifth in a row stops the connector: status `error`, no next sync, until a new sign-in or a manual sync that succeeds (`nimbus connector resume` only undoes a pause). A locked index never stops one.

**Too fast is not a failure.** A `RateLimitError` puts the connector in `rate_limited` until the time it names and counts no failure. The Google connectors read the error's reason as well as its status, because Google answers a used-up quota with 429 or with 403 (`connectors/google-quota.ts`): they wait the time Google names (an hour at most), else one minute, or an hour for a daily quota. A 403 for a missing permission is one of the other failures above: it is retried further apart each time, and the fifth in a row stops the connector.

**Overdue at start.** A sync that came due while the gateway was not running waits its own interval or five minutes, whichever is shorter (`sync/scheduler/startup-due.ts`), so a daily sync also runs on a computer that is restarted every day. At most three syncs run at once.

## monday.com

`@nimbus-dev/connectors` 0.39.0 serves the monday.com MCP tools; the gateway's own sync
(`packages/gateway/src/connectors/monday-sync.ts`) indexes boards, items and subitems over
`api.monday.com` (`API-Version: 2026-10`). Reading was checked against one small real account (one board, three items, 2026-12-26), and all five writes on 2026-12-27.

**Writes.** The five write tools have Wave 2 rows (`connector-writes/monday-rows.ts`) with the doors
and consent of Jira's. A row reads before its prompt (`monday-readers.ts`): the item, or the board
for a create. The three column writes also declare `pin`: the read must succeed, and after the answer
the gate reads again and refuses unless the column is as the prompt showed it
(`engine/pinned-state.ts`), on every door. `connectors/monday-dispatch.ts` adds a write's
calls to `connector_call_budget` without ever refusing an approved write, reports a column write whose
reply is not `confirmed` as a failure, and says a write that ran out of the gateway's time may have
been applied.

**My work.** monday has no one query for "mine", so this snapshot is built from the index after each
sync (`index/assigned-items.ts`, reached through the `assignedOpenItems` capability, bound to the
connector's own service): open rows of the signed-in account whose assignees include the user.
Once a UTC day, after a whole pass, `monday-sync/mine.ts` asks every board's owner column for
`assigned_to_me`. The ids and the time are kept in the cursor: a row the sync has not read since and
the answer did not name is left out, which is how an archived item leaves. An answer cut short
replaces nothing. An account change and connector removal clear the snapshot.

**Opening an item.** `monday-sync/fetch-one.ts` takes only the signed-in account's https item
address and writes the row as the sync does. `Syncable.reserveFetchOneCall` takes its one call from
the day's budget, or makes `targetedFetch` answer `rate_limited` before any egress row. An answer
that arrives after the connector was removed is not written, by a fetch or by a sync.

**Sources that joined later.** `monday:issue` is a decisions and glossary source that existing rows
may predate, so once such rows are behind a pass's cursor `sources/source-catchup.ts` starts the
type's own cursor at zero (`JOINED_LATER_TYPES`), also when the sign-in comes after a pass; the V74
migration is unchanged. As for every source, an item indexed after that catch-up with a change time
older than the pass's cursor is not read until a rebuild.

monday's call limit is per account and per day, so the count is in `connector_call_budget` (schema
**V125**, with `person.monday_user_id`), reached through the `callBudget` sync capability, and not in
the sync cursor, which `sync --full` and `index rebody` clear. The sync names its next run
(`SyncResult.nextSyncAt`) from what is left of the day. No IPC method is new: `connector.auth`
takes the token, and `connector.status` adds `callsToday`, `dailyCallBudget`, `accountDailyLimit` and
`boardsWithoutColumns`.

A run makes at most 40 calls, so the cursor keeps every half-done part: the pages of a board list not
yet complete (the old list stays in use until then), each board's page position, and, once monday has
dropped a position after an hour, the oldest change read, from which a `__last_updated__` rule goes on.
A subitem board the list does not show is found through its parent board's subitems column, or through
an item naming it; the column's settings were not seen on a real account.

## Azure DevOps

The gateway reads tickets, pull requests and builds itself (`packages/gateway/src/connectors/azure-devops-sync.ts` and the folder
beside it); the MCP connector of `@nimbus-dev/connectors` 0.41.0 changes tickets (below). Every request of the gateway goes through
`azure-devops/request.ts`: the host is fixed to `https://dev.azure.com`, each path part is encoded, and no
redirect is followed. Azure DevOps answers a bad token with a redirect to its sign-in page, so a redirect, a
401 and a 203 all mean "sign in again", and an answer that is no JSON is a failure, never an empty list.

**Reading.** One change stream per project (`changes.ts`, 200 tickets a page, 25 pages a run), whose place is in
the cursor. A place that Azure DevOps no longer accepts starts that project's stream again from its last complete
read. A project the token may not read (403) or that failed is kept by name in the cursor, and the others go on;
three failures in a row end the run. The project list is read once a day, and at once when the setting changed;
tickets of a project that is gone from a complete list are removed (`replaceItemSet`, `projects.ts`). Once a day
`mine.ts` asks each project what is assigned to the token's owner; when one cannot answer, the old answer stays and
all are asked again an hour later. Ticket types and their state categories differ
per project and are kept in memory for a day (`run.ts`).
The stream leaves out a ticket's parent, however it is asked, so each page is followed by one `workitemsbatch`
request for `System.Parent` (`changes.ts` `withParents`); a page whose parents cannot be read is read again.

**Pull requests.** A run has three parts, tickets, pull requests and builds, each with its own round in the cursor
(`cursor.ts`, `pr-cursor.ts`, `build-cursor.ts`); one that fails does not stop the others, and only a run that read
nothing fails. `each-project.ts` is the round over the projects that pull requests and builds share.
Per project, `pull-requests.ts` reads every open pull request, then those completed and those abandoned since the
last reading, then up to 20 it knew as open that no list named, one by one: only a 404 for one of this project's own
removes a row. Limits: 25 pages and 200 single reads a run, 1,000 open ones. The lists shorten the text and leave out
the linked tickets, so a new or changed one is read alone; a fingerprint of the list's entry (`ado_seen`) says
whether it changed (`pull-request-row.ts`). An open one's row carries `ado_open`, by which the sync finds the open ones
again when its cursor was lost. Votes are child rows of type `reviewer_state` (`reviews.ts`). Azure DevOps
answers a token without Code (Read) like a dead one, so before the first answer about code a question that such a
token may ask decides which of the two it is.

**Builds.** `builds.ts` reads per project the builds that finished since the last reading (7 days the first time), oldest
first, then the running ones (at most 100), then by their numbers those the index holds as unfinished and no list named.
Limits: 1,000 builds and 25 pages a run. Azure DevOps continues a list by the finish time of the first build it did not send; a page
that names the place it was asked with is a failure, so a list cannot go round in a circle. A build is a `ci_run` row of
the shared shape (`build-row.ts`, `ci-run-meta.ts`); while it runs it carries `ado_running`. A pull request is built from
a merge made up for it: its own branch and commit are taken from the trigger (code on GitHub) or from two named keys of
the parameters (Azure Repos); nothing else of the parameters, which may hold a team's own values, is read. From a fork
the branch is left out. Code on GitHub is stored as `<owner>/<repository>`, so `forgeOf` (`metrics/dora-config.ts`)
decides by the row's service and the shape of the name which forge a build belongs to. `metrics/dora/rollouts.ts` joins a
GitHub Actions run and an Azure build of one commit, at most an hour apart, into one deployment; a build that checks a
pull request is none.

**Repository names.** `azure_devops:<organization>/<project>/<repository>`, lower case and encoded as in an address
(`util/azure-repo-name.ts`), is the one form in settings, in `metadata.repo` and for a local clone's remote.

**Signing in.** `connector.auth` takes `org` and the token and asks five questions behind one egress row:
`connectionData`, which must name a user other than the anonymous one, the list of relation types, which needs
the right Work Items (Read), one project, which needs Project and Team (Read), and through that project one pull request, which needs Code (Read), and
one build, which needs Build (Read); when one of the last two is refused, the sign-in succeeds and its answer carries a
`note`. The old token is deleted first and the new one stored last, so an interrupted
sign-in never leaves one organization's token beside another's name. `connector.status` adds `organization`,
`projects`, `projectsNotAllowed`, `projectsNotFound`, `projectsFailed`, `pullRequests` and `builds`.

**Opening one item.** `fetch-one.ts` takes the address of a ticket, a pull request or a build on `dev.azure.com` or `<organization>.visualstudio.com`,
only in the stored organization and only in a listed project; any other organization is `unsupported_url`, before an
egress row.

**Writes.** Five Wave 2 rows (`connector-writes/azure-devops-rows.ts`) with the doors and consent of Jira's: create,
comment, title and description, state, assignee. Their readers (`azure-devops-readers.ts`) read the ticket for the
prompt, or the project's types for a create. The three changes declare `pinAs` (`engine/pinned-state.ts`): the revision
the prompt was made from goes into the call as `revision`, a field no caller may set (`engine/gateway-fields.ts`), and
Azure DevOps refuses the change when the ticket is at another one; the connector reads the ticket once more and
usually finds that first.
`connectors/azure-devops-dispatch.ts` runs only these rows' tools and reports a change whose reply is not `confirmed`
as a failure. A model or an outside agent may assign only an address of a person the index knows from Azure DevOps
(`model-write-refusals/azure-assignee.ts`), and its texts are scanned for remote content as Markdown, and as HTML too when `format` names it.
The connector runs on its own slot, `mesh:azure_devops` (`lazy-mesh/connector-spawns/azure-devops.ts`), and is given the
projects of `[azure_devops]` at its start, which it holds every call to: another list or another sign-in replaces the child, a
broken section lets none run and the log says why. The list is looked at again once the child's tools are listed, so a call
never goes to a child with an older one. Checked against a real organization on 2026-12-30: each write,
the inverse of a state, a text and an assignment, and a ticket changed while the prompt was open.

**In the reports.** Tickets are `issue` rows of the shared tracker shape (`trackers/registry.ts`), and a person has
an `azure_devops_id` (schema **V129**). `agents/_lib/azure-gaps.ts` turns what the cursor says into the gap
lines of the briefing, the stand-up, the changelog, the excellence brief and the pre-mortem, and into the `note`
beside a service's own numbers (lead time, merged pull requests, merge conflicts, deployments, failure rate, failing checks), only for a
service with a repository in Azure Repos; for one on GitHub a conditional sentence says that builds may be missing. An incident record gets only the reasons that last, because its gaps count towards its
version.

## Connector migration

**Readwise unbundling pilot, gateway PR 5** (the V73 `connector_migration` table; HITL type `extension.migrate` in the I2 frozen
set, never delegable; static D34; no new invariant). Moves an existing user of a bundled connector to its signed extension from
the built-in official registry (live for Readwise since PR 7) with ONE owner decision. The engine is `extensions/migration/migration-engine.ts`, its store
`migration-store.ts`; the table names a legacy connector at most once (`UNIQUE legacy_service_id`).

**States.** `awaiting_approval → approved | declined | failed` (the spec's `prepared` is folded into `awaiting_approval`: a row is
written only once the package is verified and staged). **Evaluate**, on every boot after the extension boot gate (skipped when
demo-rooted, never awaited, never fatal), considers each continuity entry whose legacy id is not a bundled connector and whose
legacy Vault keys are all non-blank, and **prepares** it: the full registry verification `registry.install` runs (root key,
sequence, hashes, I16), a drift check against the entry (id, root fingerprint, publisher key, resolved permissions, credential
names, item types), then a STAGE under `<dataDir>/migrations/<id>/` — no `extension` row, no Vault publisher key, no install
audit row — and the legacy service is paused with the reason. A failure leaves the row `failed` and the service paused. **Accept**
re-digests the stage, re-runs the drift check, evaluates `canConfine`, asks once, re-digests again, installs through
`installVerifiedRegistryPackage` with the BUILT-IN registry row, requires the installed `tree_digest` to equal the staged one,
writes the run grant through `approve-run.ts`'s `approveMigratedExtensionRun` (D33(c)'s two-writer rule unchanged; the grant maps
the declared credential to the EXISTING legacy Vault key, model access off), then checks the sync registrar registered the
extension under the LEGACY id and resumes it — any failure after install undoes it (the install tree's removal is best-effort, so
a locked file on Windows cannot skip the unregister and the failure record). Files such an undo could not remove, under an id with
no extension row, are removed at the next accept BEFORE the prompt; if they still cannot be, the row fails with a message naming the
extension and what to do. A "no" leaves the row `awaiting_approval`.
**Decline** deletes the stage, keeps items, re-pauses with a note naming `migrate retry`; boot never re-asks. **Retry**
(`engine.retry()`) also reopens a declined row.

**Where the decision is answered.** `migration.list|accept|decline|retry` (`ipc/migration-rpc.ts`, routed by
`tryDispatchMigrationRpc` in `ipc/server/dispatchers/migration-rpcs.ts`): each method named in `FORBIDDEN_OVER_LAN`, and all but `list` refused on a
demo root. `migration.list` and `migration.accept` are on the Tauri allowlist (**I46**): the desktop lists pending migrations and
answers one by id — accept reads `id` and nothing else from its params, and succeeds only under the engine's whitelist above (a
gateway-created `awaiting_approval` row, the baked built-in registry and root key, the staged digest, the continuity entry), the
same for every caller. `migration.decline` and `migration.retry` stay CLI-only, and `extension.install` and `extension.approveRun`
stay off the allowlist. `migration.accept` is in the bridge's `NO_TIMEOUT_METHODS`, since it resolves only once the owner answers.
`migration.accept` raises the prompt through the same gate-only executor as the extension approvals, bound to the CALLING session
(`bindConsentChannel`), so it is unicast. The prompt's payload — and so the gate's audit row — carries `fromRenderer`, an audit-only
field taken from the connection's kind: the Tauri bridge sends `session.declareKind` `ui` as the first frame of every connection
(the renderer cannot call it; it is not on the allowlist), and no params field is read for it. Rows reach a client without their staging path. Every error text the engine stores (the row, and the paused reason
`nimbus doctor` and the desktop read) or throws is path-free, and the RPC redacts again (`extensions/migration/migration-redact.ts`):
the gateway's own roots — data, extensions, config, staging, home — are replaced literally first, with either separator and
case-insensitively on Windows, so a path with a space (macOS's `Application Support` data root, a Windows profile named
`John Smith`) goes whole; then any quoted span containing a separator; then generic absolute paths. Stated bound: an unquoted
path with a space outside every known root keeps the text after its first space. The CLI is
`nimbus connector migrate` (`accept` is TTY-only with no `--yes`, as `extension approve`); `nimbus doctor` warns for pending and
failed migrations and notes a declined one quietly.

**Composition (ruling B1).** The built-in registry and the continuity table reach a gateway through the third,
composition-only parameter of `assemblePlatformServices` (`platform/migration-boot.ts`), which the production entry points never
pass — so a production gateway resolves the baked `BUILTIN_REGISTRY` and the production `CONTINUITY_TABLE` (Readwise), and boot
evaluation runs against them. Tests pass a fixture (or `builtin: null`). The one resolved value goes to the engine, the sync
registrar, the spawn verifier, the scheduler's credential resolver, `extension remove`'s purge, `RegistryFetchDeps.builtin`
and, since PR 7, the IPC paths that bind through the table on their own (`extension.approveRun`, `extension.credentialSet`,
`extension.credentialStatus`, `connector.remove`'s backing check), so no two of them can bind a legacy id differently.

**Unbundled connectors.** `UNBUNDLED_CONNECTOR_IDS` (`connectors/connector-catalog.ts`) lists the connectors the
`@nimbus-dev/connectors` package still exports but the gateway no longer bundles; today `["readwise"]`. The registry generator
and the drift audit subtract it (the audit also fails a stale entry), `BUNDLED_CONNECTORS` therefore lacks the id, and a test
requires every entry to be a catalog id with a continuity entry. The npm package keeps its Readwise server for standalone
users. Because the id is no longer bundled, `evaluate` considers its continuity entry: the migration applies to a gateway that
used to run the bundled connector and still holds `readwise.token`.

**Already installed (PR 7).** Before any fetch or prompt, `evaluate` and `accept` look at the extension row. Installed, bound
(id + verified publisher key + official root fingerprint) and holding a run grant that matches the installed version and tree
digest and maps the legacy credential: the row finishes `approved`, the stage is deleted and the legacy service resumes, with no
prompt (a disabled extension finishes `approved` and stays paused with the `extension enable` hint). Bound but with a missing or
stale grant: the row fails with the re-approve suffix (`reapproveSuffix`), and re-approving resumes the sync. Installed but not
bound: it fails saying it is not the official copy. None of these removes anything. With `[extensions] runtime = false`,
`evaluate` fetches nothing and records no row; it pauses the legacy service with a reason naming the switch. `accept` refuses
before the prompt when the Vault already holds a different key for the publisher.

**After an update.** The update daemon updates a migrated Readwise only from the built-in registry as its recorded source
(I44), and an applied update changes the tree digest, so the run grant is stale until the owner runs `nimbus extension approve`
again (I43 binds an approval to exact bytes). The sync registrar pauses the index id with that hint, and `nimbus doctor` names it.

**Known loss.** The extension path drops items the bundled connector indexed when they are dated before 1970 or carry more than
64 KiB of metadata (ruling B5); the prompt states it.

**Rejected alternatives.**

- *Install at prepare time.* An extension the owner never agreed to would appear in `nimbus extension list` and be polled by the
  update daemon; a stage is invisible until the one approval.
- *Treat "no" at the prompt as a decline.* A prompt timeout and a "no" look the same to the engine; a decline is terminal for boot,
  so it is an explicit verb instead.
- *Read the fixture registry or table from an env var for tests.* That would be a configuration path into a trust root in every
  production binary; a composition parameter only code can pass is not.
