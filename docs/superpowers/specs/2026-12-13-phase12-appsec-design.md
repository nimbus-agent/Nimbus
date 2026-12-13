# Phase 12, first project: application security — design

**Date:** 2026-12-13 · **Branch:** `dev/asaf/phase12-appsec` · **Status:** design, pre-plan.
This file never lands on `main`: what outlives the work moves to `docs/architecture.md`,
`docs/roadmap.md`, `docs/cli-reference.md` and `docs/CHANGELOG.md` before the last PR.

## 1. Intent

Phase 12 gives people who do security work tools for their own jobs (owner, 2026-12-13). It is not
about proving Nimbus itself is safe; that was Phase 11, which is deferred until users ask for it. Of
the three SecOps jobs (application security, incident response, cloud posture), the owner picked
**application security first**.

Who it serves: an AppSec engineer with Nimbus on their workstation. Their day is triage. Findings come
in from several scanners, each with its own website, severity scale and duplicates, and Dependabot
opens upgrade PRs that look safe until one breaks production. Nimbus already holds their scanners'
findings, their code, their services and owners, and their incident history in one local index. This
project turns that into two things:

- one ranked, deduplicated view of what to fix first, attributed to the owning service and team;
- a verdict on each dependency-bot PR that uses the user's own code and history, which a cloud bot
  cannot see.

Success: a security engineer keeps Nimbus open while triaging. They read `nimbus security` instead of
four vendor dashboards, and they read the `nimbus deps update` brief before merging a bump.

## 2. Goals, non-goals, anti-goals

**Goals**

1. A normalized, deduplicated findings store that every security consumer reads.
2. `nimbus security <repo|service>`: a deterministic ranking from the local index, with no live API
   call.
3. Two new sources: **Trivy** (local, offline-capable) and **GitGuardian** (secret incidents).
4. Dependency-bot PRs indexed on the repos the user cares about.
5. `nimbus deps update`, the `deps-watch` alert and `nimbus deps audit-history`.
6. Approval-gated triage actions: suppressing a Semgrep finding, reviewing a SonarQube hotspot,
   resolving a GitGuardian incident.
7. An open-vulnerability lane in the Phase 8 excellence scorecard. The roadmap already says scorecards
   consume this phase's counts.

**Non-goals (later projects or phases)**

- Wave 5 (blocking commits of tainted data, approval escalation, short-lived credentials,
  `nimbus panic`). It is a separate project, designed after this one.
- `nimbus supply-chain`, SBOM generation and Sigstore/Rekor verification.
- Posture (`nimbus posture`, Prisma, Checkov, Sysdig) and incident response (`nimbus incident`,
  FireHydrant, Rootly, Splunk, Sentinel, VirusTotal).
- TruffleHog, and the long-tail vendors as community extensions.
- `--remediate` fix PRs. Auto-merge of anything, ever.
- The signing rows carried in from Phase 9. They wait on the owner.
- A desktop panel. The CLI and IPC come first; the panel is a follow-up.
- GitLab and Bitbucket bot PRs. GitHub only in v1.

**Anti-goals: failures even if it technically works**

- **A secret value enters the index.** GitGuardian's API can return the matched secret. Trivy's secret
  scanner prints it. Neither may ever be stored, logged, sent to a model or shown.
- **A ranking that differs run to run, or that the model decides.** The order is deterministic, and
  each finding carries the reason for its rank. The model writes prose around the ranking and cannot
  drop a finding (I31).
- **Findings silently vanish because they can't be attributed to a repo or service.** Unattributed
  findings are counted and shown.
- **A brief that claims more than the data supports.** For example, "no known issues with the target
  version" when nothing was scanned at that version. Each gap is stated.
- A triage action that bypasses approval, or a deps agent that merges.

## 3. Constraints

- The non-negotiables in `CLAUDE.md`:
  - local-first
  - approval (HITL) in the executor
  - Vault-only credentials
  - MCP for every cloud call (the engine never calls a vendor API directly)
  - platform equality
  - no `any`
- Invariants that apply: I1 (scoped child env), I11 (tool-output envelope), I15 (sandbox; see the
  Trivy run), I26/I53 (connector writes behind the local owner), I29 (egress row before every
  outbound request), I31 (a synthesized brief never says less than the deterministic render).
- The 500-line cap on new files. The coverage floor of 85% line and 80% branch per file.
- `nimbus security scan` (the indexed-content secret scan, `packages/cli/src/commands/security.ts`,
  IPC `security.scan*`) already exists. The new command lives beside it.
- Write rows need their MCP tools published in `nimbus-agent/nimbus-mcp-servers` first. The gateway pin
  moves only in a gateway PR.
- Schema is at V115; this project adds V116 onward.

## 4. Approaches considered

How findings from six sources become one ranked list:

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| A | Rank at read time from raw `item` rows | No migration. But `security`, `deps update`, `deps-watch` and the scorecard lane would each re-map four or six metadata shapes, and each would deduplicate a CVE reported by two scanners on its own. | Rejected |
| **B** | **Normalized `security_finding` table, written at sync time** | One migration and a small projection per source. Every consumer, including posture and supply-chain later, reads one place. | **Chosen** (Claude's call; the owner left the how to Claude) |
| C | The model ranks raw findings | The order changes between runs, and a security brief must be reproducible. | Rejected |

Split: Wave 5 shares nothing with application security, so it is a separate project, designed next.

## 5. The design

### 5.1 The findings store (schema V116)

One row per source finding, **not** per merged finding. Triage actions address a source finding, so
the row must stay one-to-one with its `item`.

`security_finding`:

- `item_id`: the primary key, and a foreign key to the `item` row the sync wrote.
- `source`: `snyk | semgrep | sonarqube | wiz | trivy | gitguardian`.
- `kind`: `vuln | code | secret | misconfig | license`.
- `severity`: normalized to `critical | high | medium | low | info`. `raw_severity` keeps the source's
  value.
- Mapping:
  - SonarQube: `BLOCKER` → critical, `CRITICAL` → high, `MAJOR` → medium, `MINOR` → low,
    `INFO` → info.
  - Wiz: `INFORMATIONAL` → info.
  - Others: lower-cased.
- `status`: normalized to `open | resolved | suppressed`. Each source's status and triage values map
  in a per-source table. `raw_status` keeps the original.
- `cve` (nullable), `package`, `package_version`, `fixed_version` (nullable).
- `repo_urn` (nullable, e.g. `github:acme/pay`), `file_path`, `line` (nullable).
- `rule` (nullable), `confidence` (nullable: `high | medium | low`).
- `exploit_signal` (nullable). Set only when the source states one: a known-exploited or
  exploit-maturity field in the source's payload. The builder confirms which sources expose one.
  Nothing is fetched to fill it.
- `dedupe_key`:
  - for `vuln`/`license`: `cve or advisory id | package | repo_urn`
  - for `code`/`misconfig`: `repo_urn | file_path | rule | line`
  - for `secret`: the source's own incident id. Secrets never merge across sources.
- `first_seen`, `last_seen`, `resolved_at`.

**Written in the same `writeBatch` as the item.** Each source's mapping module gains a pure
`toSecurityFinding(row)` projection beside its existing item mapping. `upsertMapped` (or a sibling)
writes both rows. A finding whose item is deleted is deleted with it (FK cascade or the delete path).

**Backfill:** findings already in the index are projected once on first start after the migration,
in batches, from the existing `item` rows. No new sync is needed.

**Repo attribution: the hard part.** Only Trivy and Semgrep give a repo directly:

| Source | How `repo_urn` is found |
|---|---|
| Trivy | the scanned root's git remote |
| Semgrep | `repository_url`, parsed to a URN |
| GitGuardian | the incident's source URL |
| Snyk | the project's import origin and name (`owner/repo(:manifest)`), when the API gives them; the builder confirms the field |
| SonarQube | the project's SCM link, when present |
| Wiz | only when the entity is a repository or a container image built from one |

Anything left uses an explicit map in `nimbus.toml`:

```toml
[security.project_repos]
"snyk:<project-id>" = "github:acme/pay"
"sonarqube:<project-key>" = "github:acme/pay"
```

What still has no repo stays `repo_urn = NULL` and appears in the brief's **Unattributed** section with
a count and the top items. It is never dropped.

Service attribution happens **at read time**, through `resolveServicesByRepoUrn`
(`metrics/service-identity.ts`), so a service config change needs no re-sync.

### 5.2 `nimbus security <repo|service>`

- **CLI:**
  - `nimbus security <target>`, plus `--repo <urn|owner/name>`, `--service <id>`, `--team <name>`,
    `--severity <min>`, `--limit <n>` (default 20), `--include-suppressed` and `--json`.
  - `scan` and `help` stay reserved subcommands. A repo literally named `scan` is reached with
    `--repo`.
  - A bare target resolves as a declared service id first, then as a repo.
  - The help text lists both the new form and `scan`.
- **IPC:** a new `agents.security` method, following the excellence agent's shape:
  - a handler under `ipc/agents-rpc/`
  - a run function in `agents/security.ts`
  - `emitBriefWithSynthesis`
  - a `briefReady`/`briefError` pair
  - a new brief `kind` with its deterministic renderer and its reserved sections, which the I31
    disclosure test requires

  The roadmap's `agents.security.briefReady` name is illustrative; the builder follows whatever
  pattern the existing agents use.
- **Ranking is deterministic.** For each merged finding (grouped by `dedupe_key`, open only):

  ```
  score = severity_weight × exploit_factor × age_factor × corroboration
  severity_weight: critical 10, high 6, medium 3, low 1, info 0
  exploit_factor:  1.5 if exploit_signal; 0.6 if confidence = low; else 1.0
  age_factor:      1 + min(days_open / 90, 1)
  corroboration:   1.25 if two or more sources report the same dedupe_key
  ```

  Ties break by severity, then oldest `first_seen`, then `item_id`. The weights are named constants,
  and the builder may tune them with a test that pins the order. Each ranked line prints its reason,
  for example "high · reported by Snyk + Trivy · open 64 days · fix in 4.17.21".
- **Brief sections:**
  - **Top N**: the ranked list, each line with its owner team from the service catalog and file
    ownership.
  - **By service**: open counts by severity.
  - **Fixable now**: findings that have a `fixed_version`.
  - **Unattributed**: count and top items.
  - **Coverage**: which sources are connected, when each last synced, and which repos of the target
    have no scanner at all.

  Every number comes from the index; the command makes no live API call.

### 5.3 New sources

**Trivy.** A user-installed binary: found on `PATH` or at `[trivy] binary`. It is not bundled.

- **Gateway side:** a sync-time one-shot runner on the **`lazy-mesh/iac-cost-runner.ts` pattern**:
  1. resolve the binary
  2. build a `SandboxPolicy`
  3. check `canConfine`
  4. write the I29 egress row (only when a vulnerability-DB update will go out)
  5. spawn with bounded time and output
  6. parse the JSON
  7. clean up

  It is **never** the unsandboxed `kubectl` pattern.
- **What it scans:** `trivy fs --scanners vuln,misconfig --format json` over each configured
  filesystem root that is a git repo. The **secret scanner is off**: secrets come from GitGuardian and
  the existing `nimbus security scan`, and Trivy's secret output contains the value.
- **Sandbox policy:**
  - read-only access to the scanned root
  - one writable directory, Trivy's cache under the Nimbus data dir
  - network only to the DB registry host(s), and only when updating
- **Offline use:** `[trivy] offline = true` passes `--skip-db-update` and needs a DB already in the
  cache. The connector reports clearly when the DB is missing.
- **Indexing:** the default sync interval is daily. Items are type `finding` under service `trivy`.

**GitGuardian.** A new MCP connector in `nimbus-mcp-servers`, with the three read tools and later the
resolve tool. It has a gateway-side sync (`gitguardian-sync.ts`) over the secret-incidents API.

- **Credentials and host:** Vault key `gitguardian.api_key`. Host `api.gitguardian.com`, or a
  self-hosted base URL.
- **Item:** type `incident`. Metadata: detector, validity, status, severity, occurrences count, source
  repo/URL, file path, commit, first and last seen.
- **The matched secret value, any partial match and any hash of the secret are dropped at the mapping
  boundary.** A test feeds a response containing them and asserts they appear nowhere: item, metadata,
  `security_finding`, logs, or the model envelope.

**SonarQube security hotspots.** These aren't indexed today. The SonarQube sync gains a hotspot pass
(`/api/hotspots/search`) writing type `security_hotspot`. The review action needs it.

### 5.4 Triage actions

Three new connector write rows go in a new family file, `connector-writes/security.ts`, spread into
`CONNECTOR_WRITE_ROWS`:

| Action | Tool (published in mcp-servers first) | Reversible by |
|---|---|---|
| Suppress a Semgrep finding, with a reason | `semgrep` triage → ignored | reopening |
| Review a SonarQube hotspot (safe / fixed / acknowledged), with a comment | `sonarqube` hotspot change-status | re-review |
| Resolve a GitGuardian incident, with a resolution reason (including "secret revoked") | `gitguardian` resolve | reopening |

- **Approval:** each row goes through the existing Phase 9.7 machinery:
  - an owner turn and named approval (I53/I26)
  - a preview showing the finding and the before-state
  - the reversibility recorded

  Wave assignment and whether a typed confirm applies are the builder's call under `types.ts`. None of
  these is irreversible, so no typed confirm is expected.
- **Status refresh:** after a successful action, the next sync refreshes the finding's status. There
  is no optimistic local rewrite.

### 5.5 Dependency-bot PRs

The GitHub sync today indexes only PRs assigned to the user, awaiting their review, or authored by
them. A bot's PR is none of these.

- **Watched repos:**
  - the GitHub repo URNs of declared services (`[ci.service.*]` / `[metrics.dora.*]` repos and
    catalog services)
  - plus an optional `[github] watch_repos = [...]`

  There is no implicit "every repo I can see".
- **New pass:** per watched repo and per bot, one search: `is:pr author:app/dependabot` and
  `author:app/renovate`.
  - It covers open PRs, plus PRs merged or closed in the last 365 days on the first run, and since the
    last pass afterwards.
  - It is capped per repo and paged.
  - Its rate-limit handling is the existing sync's.
- **Item:** these are ordinary `pr` items, plus `metadata.dependency_bump`:

  ```
  { bot, ecosystem, package, from, to, manifest_path, source_repo_url }
  ```

  The fields are parsed from the PR title and body: Dependabot's "Bump X from A to B" and Renovate's
  "Update dependency X to vB" and their tables. `source_repo_url` is the package's own repository,
  taken from the release-notes links the bots put in the body. A PR whose text doesn't parse is
  indexed without `dependency_bump` and counted in the brief.

### 5.6 `nimbus deps update [<pkg>] [--service <id>] [--json]`

For each open bump PR in scope (all watched repos, filtered by package or service), the agent
assembles these sections:

1. **Your code that uses it.**
   - Filesystem v2 records only definitions today, so this project adds **import extraction**. A new
     `code_import` record `{ repoRoot, file, module }` comes from JS/TS `import`/`require` and Python
     `import`/`from`.
   - Files importing the package are listed with their owners.
   - Other languages fall back to "declared in `<manifest>`" from the existing `package.json`
     dependency items. The gap is stated for the rest.
2. **What this bump fixes.** Open `security_finding` rows on the current version whose
   `fixed_version` ≤ `to`.
3. **What is known about the target version.** Findings indexed at the `to` version, which is usually
   none. The brief says so plainly rather than implying the version is clean.
4. **Your history with this package:**
   - past bumps of it (merged bot PRs)
   - whether any was reverted
   - whether an incident on the owning service opened within 7 days of a bump's merge (incident
     engine, `item_history`)

   PR file lists aren't indexed, so the incident link is at service level, and the brief says so.
5. **CI.** This PR's check state, and whether past bumps of the same package passed CI (indexed
   GitHub Actions runs).
6. **Open upstream issues against the target version.**
   - This is **one user-initiated live call** through the GitHub MCP connector's issue search, to
     `source_repo_url` only, never the user's repos.
   - It carries an I29 egress row.
   - It is skipped with `--offline`, or when `source_repo_url` is unknown. The brief states the skip.
   - `deps-watch` never makes this call.
7. **Verdict.** A deterministic risk score from 0 to 1, built from:
   - the semver jump
   - the import count
   - the past-incident correlation
   - past reverts
   - CI state
   - upstream issue count (when fetched)
   - what the bump fixes, which lowers risk

   The model writes a one-paragraph verdict on top of the score and the sections. I31 holds.

The agent never merges, approves or comments on a PR. The deliverable is the brief.

### 5.7 `deps-watch` and `nimbus deps audit-history`

- **`deps-watch`:**
  - When the GitHub pass indexes a new bump PR, the gateway computes its risk score from the index only
    (section 5.6 without step 6).
  - Above 0.6, it adds an entry to the morning briefing, with the brief inline, routed to the owning
    service's team through the Phase 8 ownership graph. The builder locates the existing watcher and
    briefing hook.
  - The threshold is a named constant, configurable under `[deps] watch_threshold`.
- **`nimbus deps audit-history <pkg>`:** per repo, every version of the package seen. The data comes
  from merged bump PRs (from → to, merge dates) and the dependency items' `item_history`. Each version
  shows how long it was deployed and any incident correlated to it, by the same rule as step 4.

### 5.8 Scorecard lane

The Phase 8 excellence brief gains a `security` lane: open critical and high counts per service, and
the oldest open critical. It reads `security_finding`. This is the composition the roadmap promises.

## 6. Acceptance criteria (this project)

Gating:

1. A connected Snyk org with 100+ open vulns indexes, findings rows included, in under 60 s.
   `nimbus security my-service` returns the top N from the local index with no live call. The test
   asserts no egress row is written during the command.
2. A CVE reported by Snyk and by Trivy for the same package and repo appears once in the ranking,
   with both sources named.
3. A GitGuardian response containing a secret value leaves no trace of it in the item, its metadata,
   `security_finding`, logs, or the model envelope.
4. Each triage action requires named approval with a before-state preview. A rejection records
   `hitl_status = 'rejected'` and nothing reaches the vendor.
5. `nimbus deps update` on a seeded open Dependabot PR names the importing source files, what the bump
   fixes, the historical incident correlation and the CI state. With the upstream call, it also names
   the open issues against the target version. It finishes in under 15 s, from the local index plus
   that one call, which writes one egress row.
6. `deps-watch` fires on a seeded bump of a package with a recorded past incident, routes to the owning
   team, and never merges or makes a live call.
7. Trivy runs only sandboxed: on a machine where the sandbox can't confine, the connector refuses and
   says why.

The roadmap's other Phase 12 criteria (posture, FireHydrant, `nimbus incident`, supply-chain, Rekor,
identity) belong to later projects and stay open. The Wave 5 criteria belong to the Wave 5 project.

## 7. Proposed slices (one PR each, in order)

1. V116 `security_finding`:
   - the projections for Snyk, Semgrep, SonarQube and Wiz
   - severity and status maps
   - repo attribution and `[security.project_repos]`
   - backfill
2. `nimbus security <target>`: the agent, IPC, CLI, renderer and I31 sections.
3. Trivy: the sandboxed runner, its sync and its projection.
4. GitGuardian:
   - the mcp-servers connector (that repo's PR)
   - the gateway sync, mapping and projection
   - the secret-drop test
5. SonarQube hotspots read pass, then the three write rows. The mcp-servers tools come first, then the
   gateway pin moves, then the rows.
6. Bot-PR indexing (watched repos and the `dependency_bump` parse) and `code_import` extraction.
7. `nimbus deps update`.
8. `deps-watch` and `nimbus deps audit-history`.
9. The scorecard lane, the docs move (architecture, cli-reference, roadmap rows ticked, CHANGELOG) and
   the deletion of this spec from the branch.

## 8. Left to the builder

- Exact weights and the risk-score formula, within the shapes above, pinned by tests.
- Which Snyk, SonarQube and Wiz API fields give repo origin and exploit signals. Verify against the
  vendor docs or live responses, not memory.
- Trivy's DB registry host list and cache layout. The per-source status maps.
- Wave and preview wording for the write rows. The watcher hook location.
- Whether `code_import` is its own item type or metadata on files.
- Each new IPC method's routing, LAN classification and Tauri exposure. Desktop isn't in scope, so it
  stays unexposed.

## 9. Decisions after the builder check (Claude's calls, 2026-12-13)

A fresh reviewer read this as the engineer who would build it and raised eight questions. All eight
are settled here as Claude's calls, and they override the earlier sections where the two differ.

1. **Deduplication of vulnerabilities.**
   - A side table `security_finding_advisory(item_id, advisory_id)` holds every CVE and advisory id a
     finding carries. Snyk can have several CVEs, or only a `SNYK-…` id.
   - Two vulnerability findings merge when all three hold:
     - they share any CVE (an advisory id only when neither has a CVE)
     - they have the same normalized package: `ecosystem:name`, with the name lower-cased and the npm
       scope kept
     - they have the same `repo_urn`
   - `dedupe_key` stays as the display grouping key, computed from the lowest shared CVE.
   - **A NULL `repo_urn` never merges with an attributed finding.** Guessing the repo could merge
     findings across repos, which is worse than showing a duplicate. Acceptance criterion 2 is
     therefore tested with both findings attributed. When Snyk can't be attributed, fix it through
     `[security.project_repos]`.
2. **Trivy is a registered connector with no credential.**
   - It is service id `trivy` in the connector registry, so `nimbus connector` commands and the
     scheduler apply.
   - Its auth state is "binary found and sandbox can confine", or a reason why not.
   - It has no Vault key, the same as the filesystem connector.
   - Its sync is a gateway-side syncable that calls the sandboxed one-shot runner.
   - Running a local tool is not a cloud API call. The binary's own DB download is covered in point 6.
3. **Trivy's scan roots.**
   - It scans every git repo top level at or under a configured `[[filesystem.roots]]` entry,
     discovered the way filesystem v2 finds repo roots and capped the same way.
   - The remote is `origin`, else the first remote.
   - URNs use whatever forges `parseDoraRepoUrn` already supports.
   - A repo with no remote, or with an unparseable one, gets `repo_urn = NULL` and is shown by local
     path in **Unattributed**.
   - A monorepo is one repo. Subfolders are file paths inside it.
4. **The upstream-issues call in `deps update`.**
   - It goes through the GitHub MCP connector. The existing `github_issue_list` is used when it can
     filter by repo, state and text or label. Otherwise slice 7 begins with a new read tool
     (`github_issue_search`) published in `nimbus-mcp-servers`, then a gateway pin move.
   - The call dispatches through the same connector read path the write rows use for before-state reads
     (`*.before.read`). That path writes the I29 row and needs no approval prompt, because the user
     started the command. The builder verifies that path.
   - Everything else in the agent stays read-only, and I31 still holds.
5. **The scorecard lane is display-only.**
   - It doesn't change the excellence score or grade.
   - A service with no scanner covering any of its repos shows **"no scanner data"**, never a clean
     zero.
6. **Trivy's vulnerability DB updates are their own step.**
   - Every scan runs with `--skip-db-update`.
   - Before a scan, when the cached DB is missing or past the `NextUpdate` in its metadata, and
     `[trivy] offline` is not set:
     1. the runner writes the I29 egress row
     2. it runs Trivy's DB-download-only mode under a policy that allows only the DB registry host(s)
   - So a row is written exactly when the network is used: never under-written, never written for a
     run that stays offline.
   - A failed append aborts the download, and the scan then runs on the old DB with the brief saying so.
7. **Vendor write tools don't exist yet.**
   - `semgrep`, `sonarqube` and `github` have only read tools today. GitGuardian has no connector at
     all.
   - This project writes and releases them in `nimbus-mcp-servers` as separate, earlier PRs:
     - the GitGuardian connector before slice 4
     - the three triage tools before slice 5
     - `github_issue_search`, if needed, before slice 7
   - Each gateway slice then moves the pin.
8. **`deps-watch` on first run.**
   - It evaluates only PRs that are **open when first indexed**. Merged and closed history feeds
     `audit-history` and the risk inputs, never alerts.
   - A per-PR marker (`dependency_bump.watch_evaluated_at`) makes each PR evaluated once. It is
     re-evaluated only when the PR's `to` version changes, as when Renovate rebases.
   - On the first run, alerts are capped at 10. The rest appear as one summary line ("14 more open bump
     PRs scored above the threshold") in the briefing.

## 10. Fixes from the Antigravity review (2026-12-13)

Antigravity returned CHANGES REQUIRED with 18 findings. The load-bearing code claims were checked
before applying:
- `carryForwardPrKeys` preserves only the PR stat keys (`github-sync.ts:250,288`).
- Snyk keeps the first CVE only (`snyk-issue-mapping.ts:77`).
- A `reversible` row needs a registered `inverse` tool (`connector-writes/types.ts:104-112`).
- Reserved sections live in `agents/_lib/reserved-sections.ts`.
- `resolveServicesByRepoUrn` returns `candidateServiceIds`.
- Per-run profiles need D43(d) registration.

All 18 are adopted. They override sections 5 and 9 where they differ.

**Trivy (findings 1, 18)**

- **Both Trivy children run with `write: []`,** as `iac-cost-runner.ts` does.
  1. The DB-download child gets `network: [DB registry hosts]` and writes into its own empty per-run
     cwd (`TRIVY_CACHE_DIR`, `HOME` and `XDG_CACHE_HOME` all point there).
  2. The gateway then atomically moves the DB into a gateway-owned cache directory.
  3. The scan child gets `network: []`, read-only access to the cache directory and the repo root, and
     `write: []`.
- **Env and output:** env comes from `extensionProcessEnv(...)` (I1), so no ambient `TRIVY_*`, token or
  `HOME` leaks in. stderr is drained and discarded.
- **Registration:** the runner is registered under D43(d) and tested under the Linux default seccomp
  filter.
- **Egress rows:**
  - `trivy` joins `LOCAL_ONLY_SYNC_SERVICES`, so the scheduler never writes a `sync.run` row for an
    offline scan.
  - A dedicated fail-closed appender (`egress/trivy-egress.ts`, patterned on
    `egress/iac-cost-egress.ts`) runs only before the DB download.
- **OS bound, stated in the spec and the user docs:**
  - Only Linux, with the sandbox helper, enforces the per-host network filter during the DB download.
  - macOS filters by port.
  - Windows is all-or-nothing.
  - The scan step itself has no network on all three.

**Upstream-issues call (finding 2)**

- **It does not use `*.before.read`.** That action type is statically confined (D40(a)) to the write
  executor's before-state reader.
- **A new action type, `github.deps.read`,** follows the I57(c) runbook-read precedent:
  - it is a non-HITL read action, statically confined to the deps agent
  - it is dispatched through a read-only `ToolExecutor` built with `makeEgressSink`, so I29 appends
    before dispatch
  - a guard in `connectors/registry.ts` lets it reach only the issue list/search tool
- **`source_repo_url` comes from an untrusted PR body, so it is validated:**
  - `github.com` only
  - refused when the GitHub connector points at a GHES `api_base`
  - refused when the repo is one of the user's watched or indexed repos

**GitGuardian secrets (finding 3)**

- Matched values, partial matches and secret hashes are stripped **inside the GitGuardian MCP server**,
  in every read tool and before-state read. They are stripped again at the `gitguardian-sync.ts`
  mapping boundary.
- A self-hosted base URL is HTTPS-only (or loopback HTTP), and redirects are same-origin only
  (`fetchSameOriginOnly`, as `github-sync.ts` does).
- Raw HTTP error bodies are never logged.
- The secret-drop test runs at both layers.

**I31 reserved sections (finding 4)**

- **`security` brief:**
  - Reserved, re-attached verbatim: `## Top findings`, `## Unattributed`, `## Coverage`, `## Gaps`.
  - Synthesizable: a `## Summary` prose section, so `hasRewritableProse` holds.
- **`deps_update` brief:**
  - Reserved: `## Gaps`, plus the verdict's score and facts.
  - Synthesizable: the one-paragraph verdict prose.
  - Interleaved gap disclosures are registered in `brief-disclosures.ts`.
- Both kinds get a `SynthInput` kind, a deterministic renderer and `RESERVED_HEADINGS_BY_KIND` entries.
- The intent line in section 2 is narrowed: the model cannot drop a finding *because the ranked list is
  a reserved section*, not because of I31 in general.

**Approval and surface classification (finding 5)**

- The three triage action types join `HITL_REQUIRED_BACKING` (I2), and the write manifest is
  regenerated (`gen:connector-write-manifest`).
- They are model-offerable through the I53 door, for an enabled wave and a named approval. They are
  **not** agent-door approvable (I58): the agent door lists no security rows in v1.
- `agents.depsUpdate` is owner-only:
  - it is in `FORBIDDEN_OVER_LAN`
  - it is not on the HTTP agent route or the MCP server
  - it is not in `FLEET_ELIGIBILITY`
- `agents.security` reads only the local index. The builder classifies it like the excellence agent.
- **Untrusted text is sanitized and length-capped before rendering or synthesis:**
  - this covers scanner titles, rule messages and upstream issue titles
  - control and bidi characters are stripped
  - Markdown headings and links are escaped
  - upstream issues are rendered by title only, never body

**Sources must store more (finding 6)**

Slice 1 widens the Snyk, SonarQube and Wiz syncs and mappings:
- **Snyk:** every CVE and advisory id, `ecosystem`, ignored or status state, and the project's origin
  and name, carried in `SnykMappingContext`.
- **SonarQube:** `resolution`, so a false positive or won't-fix maps to `suppressed`, and the project's
  SCM link.
- **Wiz:** keeps cloud issues, but projects only what it can map. Wiz issues without a CVE or package
  become `misconfig` findings with no package. The builder confirms which Wiz fields give an image's
  source repo.

Backfill is best-effort on rows indexed before the upgrade. The brief's `## Gaps` says how many rows
lack `ecosystem` or status until the next sync refreshes them.

**Dependency-bot PR state (finding 7)**

- `dependency_bump` is added to `carryForwardPrKeys`, so detail enrichment and event upserts keep it.
- The watch marker (`evaluated_at`, last evaluated `to` version) lives in its own table keyed by
  `item_id` (V116 or the slice-8 migration), never in `item.metadata`.
- Section 5.5's description is corrected: today's snapshot searches cover assigned issues, PRs awaiting
  review and authored PRs, and the user-events feed adds any PR the user touched. A bot PR the user
  never touched is still missed, so the watched-repo pass stands.

**Scorecard wording (finding 8)**

`security` is an independent `Lane<...>` beside `change`, `dora`, `flags` and `incidents` in
`ExcellenceBrief`. The excellence brief has no overall score, so there is nothing for it to change.

**Services and monorepos (findings 9, 15)**

- `resolveServicesByRepoUrn` reads declared services (`[metrics.dora.*]` / `[ci.service.*]`) only.
  Catalog services (Backstage, `catalog-info.yaml`) come through `buildServiceViews`.
- Attribution uses `buildServiceViews` repos for both kinds.
- A finding is attributed to **every** claimant in `candidateServiceIds`. A repo claimed by several
  services is labelled "shared repo: a, b, c", so no claimant looks clean.

**Triage entry point and reversibility (finding 10)**

- **Entry points:**
  - the `nimbus ask` model door (I53), after the owner enables the security rows
  - `nimbus security triage <finding> <suppress|review|resolve> --reason <text>`, which dispatches
    through the same executor path the owner's own connector-write commands use; the builder finds and
    reuses that path
- **Reversibility:** each triage tool takes the target status, so its `inverse` is the same tool id.
  `before.captures` records the prior status.
- **Before-state reads:**
  - existing: `semgrep_get`
  - new in mcp-servers before slice 5: `sonarqube_hotspot_get`, plus `gitguardian_get` (which comes with
    the connector)
- If a vendor API can't restore the prior status, that row ships `reversibility: unknown` rather than
  claiming `reversible`.

**Deduplication (finding 11)**

- Vulnerability merging runs **at read time**, as connected components over
  `(advisory_id, normalized package, repo_urn)` with `repo_urn IS NOT NULL`, using
  `security_finding_advisory`.
- `dedupe_key` is stored only for `code`, `misconfig` and `secret`. A vulnerability group's display key
  is computed on the merged group.

**`deps update` data (finding 12)**

- Slice 6 stores `head_sha` on PR metadata, so CI runs can be matched.
- Acceptance criterion 5 is bounded:
  - it covers one named `<pkg>`, with synthesis off or local
  - without `<pkg>`, upstream calls are capped (default 5 per invocation), each with its own egress row
  - a remote synthesis model writes its own `model` row, which is expected
- Version comparison is per ecosystem: semver for npm and Cargo, PEP 440 for PyPI, Go module rules for
  Go. It fails closed: a version that can't be compared is listed in `## Gaps`, never counted as "no
  fixes".

**`deps-watch` routing (finding 13)**

"Routed to the owning team" means the **local** morning-briefing entry is labelled and grouped by the
owning team and service from the ownership graph (D45). Nothing is posted outward.

**SonarQube scope (finding 14)**

Only SonarQube `type = VULNERABILITY` issues and the new `security_hotspot` items are projected into
`security_finding`. Bugs and code smells stay out.

**Imports (finding 16)**

- JS/TS subpath specifiers normalize to the root package (`lodash/fp` → `lodash`,
  `@s/p/x` → `@s/p`).
- Python names normalize the top-level module and `-`/`_`.
- The brief states that distribution-vs-module aliases (`Pillow` → `PIL`) and dynamic imports are not
  resolved.

**CLI (finding 17)**

`nimbus security scan --service` filters by connector. `nimbus security --service` takes a declared
service id. The help text says so, and the new command hints when its `--service` value matches a
connector name instead.

## 11. Fixes from the Antigravity re-review (2026-12-13)

11 of the 18 earlier findings were resolved. The seven points below remained, and each is adopted.
They override earlier sections where they differ.

1. **`nimbus security triage` has its own executor and a full surface classification.** The owner's
   direct write executor (`buildOwnerPushExecutor`) has no before-state runner, and D40(b) confines
   `createBeforeStateRunner` to three executors.
   - Slice 5 adds `buildSecurityTriageExecutor` in `engine/run-ask.ts`, wired with
     `createBeforeStateRunner({ readsEveryOrigin: true })`. **D39(e) and D40(b) are updated in the same
     commit**, following the triple rule.
   - So acceptance criterion 4's before-state preview holds on both entry points.
   - The new IPC method `security.triage`:
     - is in `FORBIDDEN_OVER_LAN` (I5)
     - is owner-kind only (`requireOwnerKind`: `cli`/`ui`; I63)
     - is off Tauri (I7), HTTP and MCP
     - is refused on a demo gateway (I41)
     - allows no delegation (`humanOnlyConsent`; I20)
     - looks rows up with `connectorWriteByActionType`, never by spelling a tool id (D20)
2. **The agent door excludes the triage tools explicitly.** The I58 allowlist was retired (AD3b), so
   any model-offerable row is agent-door approvable by default. Slice 5 adds the three triage tool ids
   to the exclusion in `connectors/connector-writes/agent-door.ts`, beside `slack_message_post_dm`. It
   updates I58 and pins the exclusion in `i58-agent-door.test.ts`.
3. **`agents.depsUpdate` is confined on the local socket too.**
   - It is `cli`/`ui` only (`requireOwnerKind`, matching `incident.investigateLive`).
   - It forces `--offline` on a demo gateway (I41).
   - Its `github.deps.read` executor uses a fail-closed consent channel (`NEVER_ASKED_CONSENT`), so a
     policy that demands approval on the read fails closed instead of hanging.
4. **`head_sha` is carried and fetched.**
   - `head_sha` joins `dependency_bump` in `carryForwardPrKeys`.
   - The bot-PR pass detail-fetches each open bot PR through the existing PR detail enrichment, because
     search hits carry no `head.sha`.
5. **Trivy's egress rows reuse `sourceType: "sync"`.** `egress/trivy-egress.ts` calls
   `appendEgressEntry` directly, fail-closed, with destination `trivy` and a payload naming the DB
   registry. This bypasses the `LOCAL_ONLY_SYNC_SERVICES` filter on purpose, only for the DB download.
   There is no new `CoverageClass` and no change to `prove.ts` or the schema's `source_type`.
6. **Trivy runner placement.**
   - The policy prefix is `com.nimbus.trivy.`. It gets a D43(d) registration only if Trivy's Go runtime
     turns out to need the `pidfd_send_signal` seccomp exception. Otherwise there is no D43(d) change,
     and section 10's line is corrected.
   - The per-run env sets `HOME`, `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`, `USERPROFILE`, `APPDATA`,
     `LOCALAPPDATA` and `TRIVY_CACHE_DIR` to the per-run directory.
   - The run and cache directories sit **beside `sandboxDir`, never under `dataDir`** (the filesystem
     connector can write `dataDir`). This replaces section 5.3's cache location.
   - Before the DB is moved into place, the download child is reaped and the files are checked for
     symlinks.
7. **`triage` is a reserved subcommand** beside `scan` and `help`. A repo literally named `triage` is
   reached with `--repo`.

## 12. Final fixes (Antigravity third pass: APPROVED WITH FIXES, 2026-12-13)

1. **Bot-PR detail fetch.**
   - The bot-PR pass fetches PR detail (`pullDetailUrl`) **directly** for each open bot PR whenever
     `head_sha` is missing or the PR's `updated_at` has advanced. That happens when a bot rebases.
   - It does not go through `selectPrEnrichCandidates`, which never re-selects an enriched PR and is
     capped at 10 per tick across all states.
   - Closed and merged history PRs are not detail-fetched.
2. **Executor consent wording.**
   - `buildSecurityTriageExecutor` is built with `delegation: undefined` (no I20 delegation) **and**
     `humanOnlyConsent`, so only a human answer counts. It has no standing-rule dependency (I55).
   - Section 11.3's example is corrected: `agents.depsUpdate` matches `incident.investigateSynthesize`
     (`requireOwnerKind`, `cli`/`ui`), not `incident.investigateLive` (`cli` only).

**Approval:** Antigravity, the spec approval gate per the owner's 2026-11-05 ruling, approved this
design on its third pass, with the two fixes above applied.
