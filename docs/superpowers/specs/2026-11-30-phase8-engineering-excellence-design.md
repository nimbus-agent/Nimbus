# Phase 8 — Engineering Excellence: design

Date: 2026-11-30 · Branch: `dev/asaf/phase8-design` (this file never lands on `main`; its durable
content moves to `docs/architecture.md`, `docs/roadmap.md`, `docs/cli-reference.md` and
`docs/CHANGELOG.md` as each slice ships).

Scope is the owner ruling of 2026-11-30 (`docs/roadmap.md` § Phase 8 § Structure): Wave 1, Wave 3,
`nimbus excellence`, Wave 7's two HTTP routes, and the three cost rows. Stretch rows and the rows
moved to Phase 19 § Wave 5 are out of scope.

## 1. Intent

Owner goal (OR-ECO-1): **more users, one engineer at a time.** Phase 8 gives one engineer a local,
queryable view of the services they work on — who owns what, which flags are stale, how the service
is doing — without requiring an internal developer portal, and makes Phases 12 and 13 possible by
giving them `service` / `team` items to attribute findings to.

**Success:** an engineer with only `nimbus.toml` and their repos runs `nimbus services` and sees
their services with owners; `nimbus ask "who owns src/billing/retry.ts?"` answers from the index;
`nimbus flags --stale` lists flags worth deleting; `nimbus excellence` gives a one-screen brief.

**Anti-goals (a failure even if it "works"):**

- A catalog that is empty unless you run Backstage.
- Any number rendered as `0` that was never measured (house honesty rule; `negotiate`, `stats`).
- A stale-flag or cost figure presented as exact when it is a heuristic or estimate.
- Breaking any consumer of today's `nimbus.toml` service ids (DORA, `stats`, pre-mortem, preflight,
  on-call, incident engine).
- An outbound call that is not in the egress ledger, or not the user's opt-in.

## 2. Current state (verified 2026-11-30 against `b8933dfbc`)

- A "service" today is a hand-written `[metrics.dora.<id>]` / `[ci.service.<id>]` block
  (`config/service-config-toml.ts`, type `ServiceConfig` in `metrics/dora-config.ts`) with bindings:
  repos, PagerDuty, JSM tags, Sentry, data models, `dependsOn`, chat aliases, Argo CD apps,
  `feature_flags` (`<launchdarkly|unleash|split|flagsmith>:<project>[:<flag>]`). There is no indexed
  `service` / `team` / `component` item and no Backstage code.
- `service` already exists as a **graph entity** type (not an item type): ad-hoc ones are minted by
  `graph/graph-populator.ts` from OpenAPI specs (`openapi:service:<name>`, ~L501) and Sentry projects
  (`<service>:<project>`, ~L1056), and the S1 ownership graph has `person --owns--> service`.
- A local `[[filesystem.roots]]` workspace is already linked to its forge repo by the ownership pass
  (`workspace --tracks_remote--> repo`, `ownership/repo-remote.ts`), so file → repository resolves
  today.
- Ownership today is git-blame-derived (S1, V51, `ownership/`, `nimbus owners`). The `ownership`
  brief discloses "no CODEOWNERS and no on-call rotation" (`agents/_lib/brief-disclosures.ts`).
- No connector reads arbitrary repo files (no CODEOWNERS / `catalog-info.yaml` fetch).
- Flag connectors (LaunchDarkly, Flagsmith, Split, Unleash) index `feature_flag` items. None records
  a served rollout percentage: LaunchDarkly records per-env on/off (`env_states`), `temporary`,
  maintainer; Flagsmith `default_enabled`; Split `rollout_status`; Unleash its own `stale` boolean.
  Phase 7 added flag change times for Unleash, Split and Flagsmith (#2255).
- Pre-review exists locally (`prreview/`, `ipc/prreview-rpc.ts`, dispatched from
  `ipc/server/dispatchers/ops-rpcs.ts`), not under the `agents.*` namespace, not over HTTP.
- Incident assembly exists (`incident/assemble.ts` `assembleOne`, read-only per I57(a)).
- The Terraform apply preview is `connectors/connector-writes/iac-plan-preview.ts` (pure, I54).
- Snowflake, BigQuery, Databricks, Airflow and dbt connectors exist; none reads query history or
  query cost. No pricing substrate exists; the Cost Pack holds the user's own billing lines
  (`finops/cost-line-store.ts`).

## 3. Decisions (owner, 2026-11-30 brainstorm)

| # | Decision |
| --- | --- |
| P8-1 | Services come from **layered sources**: `nimbus.toml` (declared), repo files (`CODEOWNERS`, `catalog-info.yaml`), and an optional Backstage server. Merge by service id; a declared `nimbus.toml` value always wins; every field records its source. |
| P8-2 | Wave 1 build order: index declared services → repo-file fetch → Backstage connector → `code_symbol → service → team` lookup + `nimbus services`. |
| P8-3 | Stale flag = **vendor-native heuristic** (option B): on in every environment and unchanged for N days (default 90), plus Unleash's `stale` and LaunchDarkly's `temporary` as inputs; each result names the rule that fired. No rollout-percentage fetch. |
| P8-4 | Cost in the approval: **local context from the user's own billing history by default** (resource types beside each cloud service's average daily spend; no dollar delta — revised after builder-check Q8); **Infracost as opt-in** for a real delta (egress-ledgered; API key in the Vault). |
| P8-6 | (owner, 2026-11-30, after S2 research) Stale rule applies **where the data exists**: only LaunchDarkly indexes per-environment on/off (`env_states`), so the on-everywhere-and-unchanged rule plus `temporary` runs for LaunchDarkly, Unleash contributes its own `stale` marker, and Flagsmith and Split flags are reported as "cannot be judged yet" with a count — never as fresh. Per-environment on/off indexing for Flagsmith (already fetched, discarded) and Split joins S2's connector work, after which they enter the rule. The stale check is a built-in morning-briefing section, not a watcher (watchers fire on item change; staleness is the absence of change). |
| P8-5 | All five FinOps/sustainability connectors (CloudHealth, Flexera/Spot, Cloud Carbon Footprint, Climatiq, Watershed) **gate Phase 8**. |

## 4. Approaches considered

**Service source (P8-1).** (a) Backstage-only — matches the roadmap row literally, but most single
engineers run no Backstage, so the catalog would be empty for them; rejected against the goal.
(b) `nimbus.toml`-only — no new connectors, but no owners/teams beyond what the user types.
(c) **Layered** (chosen) — `catalog-info.yaml` *is* Backstage's entity format, so one parser serves
the repo file and the server API; the marginal cost over (a) is the repo-file fetch.

**Stale flags (P8-3).** (a) True served percentage — extend all four connectors to fetch targeting
rules; one extra call per flag per sync, two-repo work, and LaunchDarkly segment-targeted rules do
not reduce to one number. (b) **Vendor-native heuristic** (chosen) — no new API load; matches each
vendor's own notion of staleness; disclosed as a heuristic.

**Cost in the approval (P8-4).** (a) Infracost — per-resource accurate, but pricing comes from
Infracost's cloud API (egress + key). (b) **Own-history context** (chosen as default) — fully local; the
stored cost lines carry no per-resource cost, so it shows spend context, never a delta. (c) A bundled
public price table — a real offline number, rejected for its maintenance load and staleness. Both, with (a) opt-in.

## 5. Slices

Order: **S1 Wave 1** first (S6 reads it). **S2 Wave 3, S3 Wave 7, S4 data FinOps, S5 FinOps
connectors + cost in the approval** are independent of S1 and of each other. **S6 `nimbus
excellence`** last.

### S1 — Wave 1: service catalog & ownership

**S1a — declared services as items (gateway only).** Project each `ServiceConfig` into a `service`
item (service `nimbus`, `externalId` = `service:<id>`) on config load / reload, so a service is
searchable and linkable like any other item. `ServiceConfig` stays the source of truth for every
existing consumer; the item is a projection, never read back into config.

**S1b — repo-file fetch (gateway only; corrected at planning 2026-11-30).** Gateway sync never calls connector MCP tools: GitHub/GitLab sync talk to the REST APIs directly (e.g. the PR changed-files pass, `prfiles/pr-file-fetch.ts`, `github-sync.ts` `runPrFilePassBestEffort`), so the fetch below is a bounded per-tick pass inside the GitHub and GitLab syncs, not a new connector tool, and S1b needs no `nimbus-mcp-servers` release. The rest of this paragraph describes the tool shape it originally assumed; read "tool" as "sync pass".
**(original text)** A read-only "fetch these named files at the default branch"
tool on the GitHub and GitLab connectors (`nimbus-mcp-servers`), called by gateway sync for each
repo bound to a declared service (and, after S1c, each repo a Backstage entity names). Fixed path
allowlist: `CODEOWNERS`, `.github/CODEOWNERS`, `docs/CODEOWNERS`, `catalog-info.yaml`,
`catalog-info.yml`. Size cap per file; files are parsed in the gateway, never sent to a model.
*(Q3, my call)* The tool takes `repo` + a path list and returns one status per path: `found` (with
content), `missing`, or `over_cap`. It runs at sync time on the repo's existing sync cadence; results
land in a new table keyed by (repo, path) with `status` and `fetched_at`. A repo never fetched has no
row, so "no CODEOWNERS" and "not fetched yet" stay distinguishable and briefs say which. Each
connector change is a two-PR sequence (mcp-servers publish, then the gateway pin).

- `CODEOWNERS` → path-pattern → owner (user or team handle) rules, stored per repo.
- `catalog-info.yaml` → Backstage entities (`Component`, `API`, `System`, `Resource`, `Group`) through
  the shared entity parser (below). Multi-document YAML supported; unknown kinds ignored and counted.

**S1c — Backstage connector (both repos).** Read-only connector over the Backstage catalog API
(`/api/catalog/entities`), self-hosted base URL + token in the Vault. Same shared entity parser.
`catalog.entity.update` HITL write is **not** in this slice (new connectors start read-only; a later
row if wanted).

**Shared entity parser.** One pure module maps a Backstage entity (from a file or the API) to
`service` / `component` / `team` items plus relations: `service → repository` (from
`github.com/project-slug` / `backstage.io/source-location`), `service → on-call` (PagerDuty
annotation), `service → dashboard` (Datadog/Grafana annotations), `service --owned_by--> team`,
`component --part_of--> system`.

**Graph (builder-check Q1, my call; corrected at planning 2026-11-30).** The canonical declared
service node already exists: the ownership pass writes `type: "service"`, external id
`service:<id>`, service `nimbus`, namespace `ownership` (`ownership/ownership-pass.ts` ~L445, L731),
but only for services bound to a tracked repo. The catalog writes the **same** entity under a new
`catalog` metadata namespace (`EntityMetadataWriter` gains `"catalog"`; `service` is already
co-owned), so every declared service has a node even with ownership disabled. It links the ad-hoc
Sentry (`sentry:<project>`) and OpenAPI (`openapi:service:<id>`) service entities to it with the
existing `belongs_to` relation type — `graph_relation.type` is FK-constrained, and reusing an existing
type keeps S1a migration-free. `team` becomes a graph entity in S1b/S1c with
`service --owned_by--> team` (that slice adds the relation type).

**Merge.** Items from all sources for the same id merge into one service view; per field the order
is declared `nimbus.toml` > Backstage server > `catalog-info.yaml` > `CODEOWNERS`. Each field
carries `source`. A Backstage entity matches a declared service by explicit name equality, or by a
`nimbus.toml` key `catalog_ref = "component:default/payments"` (new optional key) when names differ.
A Backstage-only or file-only service is listed by default, marked by source.
*(Q2, my call)* Each source writes its own item; the merged view is computed at **read time** (no
materialised merged row, so no rewrite-on-every-sync). A Backstage-only service's id is its entity
`metadata.name` lower-cased; its namespace/kind is kept as `catalog_ref`. Two non-declared sources
with the same name merge; a declared id always absorbs a same-named catalog entity.

**S1d — `code_symbol → service → team` + `nimbus services`.** Resolution: file path → repository →
service (via the service's bound repos; within a monorepo, by `catalog-info.yaml` location or a
`nimbus.toml` `paths = [...]` glob, new optional key) → team (service owner). For the file-level
owner, CODEOWNERS' last-matching rule. *(Q4)* file → repository uses the existing
`workspace --tracks_remote--> repo` edge. *(Q5, my call)* In a repo bound to several services, a file
matching no service's `paths` (or several) resolves to **ambiguous**, listing the candidates — never
the first service. `nimbus ask "who owns <file>?"` reaches it through an agent
tool; the `ownership` brief gains a CODEOWNERS lane and its disclosure is corrected.
`nimbus services list [--owned-by <team>] [--declared] [--source <src>] [--json]`,
`nimbus services show <id>` (every field with its source). `--scorecard-status` is **dropped**:
scorecards came from Cortex/OpsLevel/Port, now long-tail; Backstage has no scorecard entity.
Recorded as a scope note in the roadmap.

### S2 — Wave 3: feature flags

- **Reads (both repos):** LaunchDarkly segments + `experiment` item type; Flagsmith environments +
  segments as items; **Statsig** new read-only connector (gates, dynamic configs, experiments →
  `feature_flag` / `experiment`). Split and Unleash: confirm the read side is complete; change times
  already shipped.
- **Writes:** three rows through the existing write-row table and doors (I53/D39–D41): LaunchDarkly
  environment override, LaunchDarkly kill switch, Split kill switch. Previews show environment first,
  before/after state, segments affected. Statsig writes (`gate.update`, `experiment.publish`) are
  **not** built — recorded as a stated bound.
- **Stale-flag watcher:** a watcher condition evaluated over indexed `feature_flag` items per P8-3;
  threshold `[flags] stale_after_days` (default 90). Fires into the morning briefing. Each hit names
  its rule (`on-everywhere-unchanged`, `unleash-stale`, `launchdarkly-temporary`). A flag with no
  change time is **not** stale (unknown ≠ old) and is counted as unverifiable.
- **`nimbus flags list|show`** with `--stale`, `--service <id>` (via the service's `feature_flags`
  binding), `--environment <env>`, `--json`.

### S3 — Wave 7: contextual HTTP reads

- **Pre-review (revised after Antigravity binding #1).** `prreview.run` is owner-only
  (`isOwnerKind`, `ipc/prreview-rpc.ts`) because the brief quotes the owner's own past review text.
  It therefore does **not** join `AGENTS_RPC_HANDLERS`: `EXTERNAL_AGENT_NAMES` also feeds the MCP
  agent tools and ChatOps, where a shared channel would read that text. Instead a dedicated
  `POST /v1/prereview` route under a **new `prereview` clip scope**, absent from `LEGACY_SCOPES` so
  the owner grants it deliberately (`nimbus clip scopes <label> --set …,prereview`), the same pattern
  as `data`. Holding a token is the owner gesture: clip tokens mint only in an owner-opened pairing
  window (I30). The handler calls `buildPrereviewBrief` directly (the IPC `isOwnerKind` gate stays
  untouched for socket callers) and answers **synchronously** with `{ markdown, brief }` — the build
  is deterministic with no model, so the `{runId}` + poll contract would only add latency. It is a
  **bearer-authed read route** like `POST /v1/clips/related` (`ipc/http-server.ts` ~L283): it
  branches off before `dispatchWriteRoute`, runs on the read-only handle, and is **not** on
  `WRITE_ROUTE_ALLOWLIST` or the I13 list (I13 forbids read POSTs there; Antigravity round 2).
  Scope checked via a new `ROUTE_KEY_PREREVIEW` in `ipc/http-route-auth.ts`; `prereview` is added to
  the clip `ApiScope` union. Read-only, nothing posted, no egress row.
- **Incident records:** `GET /v1/incidents?url=<alert page URL>` resolves the indexed incident whose
  `item.url` equals the given URL (normalised; *Q6, my call* — `assemble.ts` reads `url`; several
  matches → newest by `modified_at`, the count disclosed) and returns the existing read-only incident
  assembly (`IncidentRecordV1`). 404 when no match. Scope (binding #2): the existing **`data`** clip scope — an incident record is
  raw index content, the same class as `GET /v1/items/{id}`; registered in `ipc/http-route-auth.ts`
  and off `HTTP_ROUTES`/`openapi/v1.yaml` like every other clip-scoped read. No write, no egress
  row; I57(a) unchanged.

### S4 — Data FinOps attribution

Read-only query-history reads that carry cost: Snowflake `ACCOUNT_USAGE.QUERY_HISTORY` (+ warehouse
metering for credit cost), BigQuery `INFORMATION_SCHEMA.JOBS` (bytes billed → on-demand price),
Databricks `system.billing.usage`. Attribution key, in order: dbt / Airflow query tags or job labels
→ notebook / job id → executing user. Surfaced in `nimbus cost why` and the cost series; every brief
states attribution coverage (`% of spend attributed`) and names unattributed spend, never drops it.

### S5 — FinOps connectors + cost in the approval

- **Five read-only connectors (both repos):** CloudHealth, Flexera/Spot, Cloud Carbon Footprint,
  Climatiq, Watershed. Cost ones feed the cost series through the existing cost-line contract
  (`finops/cost-item-contract.ts`); carbon ones add a carbon series (kgCO2e per service/day) feeding
  the SRE loop's lower-carbon recommendations. Where an API requires an enterprise contract, the
  connector still ships and the requirement is a stated bound in its docs.
- **Cost in the approval (P8-4):** the iac apply preview gains a `Cost:` block.
  - Default (owner, 2026-11-30, after builder-check Q8): **context, not a delta.** Cost lines hold
    daily spend per cloud service with no per-resource breakdown or resource counts
    (`finops/cost-item-contract.ts`), so no per-resource price can be derived. The block lists the
    plan's created/replaced/destroyed resource types grouped by cloud service, beside that service's
    average daily spend from the user's cost lines (last 30 days), e.g. `creates 3 aws_instance —
    your EC2 spend averages $41/day`. It never prints a dollar change. A resource type with no
    mapped cloud service, or a service with no cost lines, prints `no history`. The Terraform
    resource-type → cloud-service map is a small static table (builder's call on its shape).
  - Opt-in `[iac] cost_estimator = "infracost"` (revised after binding #3): runs only **after** the
    plan has settled and been hashed, on a copy of that exact plan JSON, so plan purity (I54) is
    untouched and the cost block is informational. `infracost` is third-party code, so it runs as a
    sandboxed child through the same sandbox runner as every iac child (I15 / D10), under a new
    per-run `iac-cost` profile: no credentials but its own key, read access to the plan copy only,
    network limited to the Infracost pricing host on 443 (Linux via the I50 forwarder). Its key is
    read from the Vault (`infracost.api_key`) and passed only in that child's scoped env
    (`extensionProcessEnv`, I1); never written to disk or logs. One egress-ledger row is appended
    before the spawn (I29; append failure → no spawn, default block shown). If the sandbox cannot
    confine the profile on this OS (`canConfine`), no egress row is written, nothing spawns, and the
    preview shows the default local block with that reason — never an unconfined run. The I15 doc's write-exception list gains no entry (the profile writes nothing). A failure falls
    back to the default estimator with the reason printed.
  - The cost block is computed by the gateway from the same hashed plan (I54); it is informational
    and never changes what is approved.

### S6 — `nimbus excellence`

Built-in read-only agent per `nimbus-agent-patterns`: parallel lanes over service catalog, DORA
(existing calculators), flags (counts + stale), recent deploys/incidents. `--service <id>` |
`--team <name>`; emits `agents.excellence.briefReady`; joins the agent catalog and the external agent
surfaces. A lane with no data reads "could not be computed".
*(Q9, my call)* "Recent change" = merged PRs + deploys in the window per service, via the service's
bound repos and deploy bindings (the same joins `nimbus stats` uses); with S1 only partly built it
covers declared services only and says so. Acceptance per roadmap: top 3 services
by recent change, 4-metric DORA snapshot, stale flag count, open-incident count, under 15 s.

## 6. Constraints

All seven non-negotiables; no new invariant is expected (every slice reuses an existing door:
I53/D39–D41 for flag writes, the scoped clip-token read pipeline and I45 for the two HTTP reads, I29 for Infracost egress, I54 for the preview).
If a slice does need one, the triple rule applies. New files under 500 lines; schema migrations per
`nimbus-db-migrations` (current V110). Connector work follows the two-repo rule: the gateway pin moves
only in a gateway PR.

## 7. Left to the builder

Item-type names beyond `service`/`team`/`component`/`experiment`; relation type names; storage shape
for CODEOWNERS rules; YAML parser choice (must pass `audit:js-licenses`); URL normalisation rules for
the incident route; exact BigQuery on-demand price source (must be local config, not fetched);
per-slice PR boundaries — except that every connector change is two PRs: `nimbus-mcp-servers`
first (publish), then the gateway pin + sync/parse/graph wiring.

## 8. Review record

Builder check (2026-11-30): 10 questions; 9 settled as builder calls marked *my call* above; Q8
(no per-resource cost in the stored lines) went to the owner, who chose context-not-delta. Antigravity
round 1: three binding findings (pre-review auth, incident-route scope, Infracost sandboxing), all
fixed in § 5 S3/S5; non-binding: scorecard roadmap note (done at S1d), Statsig bound wording,
synchronous pre-review (adopted), two-PR staging (§ 7). Round 2: one binding finding (pre-review is a
read POST, so off the I13 write allowlist, like `/v1/clips/related`), fixed; non-binding route-key /
`ApiScope` / `canConfine` fallback notes adopted. Round 3: **APPROVED** (2026-11-30); its one wording note (§ 6) applied.
