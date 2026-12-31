# Briefs about code and teams

The built-in agents that answer one question each: who knows this, what does this change touch, why is this line here. Also the settings every brief shares. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

`[persona]` sets the tone of these briefs: see [Tone and personal preferences](./configuration.md#tone-and-personal-preferences).

Built-in agents that answer team-level questions from the local relationship graph and indexed metadata. Each agent is read-only, never triggers HITL, and streams a Markdown brief to stdout.

**Brief synthesis.** Every built-in agent's Markdown brief can be rewritten by a local LLM (Ollama or llama.cpp) into more natural prose before it reaches you, instead of the deterministic template render. With Ollama running, this happens **by default** — set `synthesis = "off"` below to keep the deterministic-only behaviour. Two honesty guards protect a rewrite from saying less than the deterministic render promised (invariant **I31**). Disclosure-only sections — `## Gaps` for all twenty-five brief kinds, plus `nimbus negotiate`'s `## Sources` and `## Evidence not available from the index` — are never shown to the model at all: the renderer builds them and re-attaches them verbatim afterwards, so a rewrite cannot drop one by construction. Disclosures woven into prose the model *is* meant to rewrite are covered instead by a `requiredPhrases` anchor check, which spans the whole interleaved set — `negotiate`'s seven null-lane disclaimers, its window, ownership-accountability, list-truncation and `unattributable` clauses, and `glossary`'s two definition-provenance lines. A rewrite that drops any of them is discarded and the deterministic render is served instead. Each sentence and its anchor have a single definition in `agents/_lib/brief-disclosures.ts`, read by both the renderer and the guard, so the two cannot drift apart. A rendered brief always carries a plain-language footer stating its own provenance: deterministic by design (`synthesis = "off"`, or no LLM registry wired), deterministic because no eligible provider was resolved, deterministic after an attempt was made and then discarded (with the reason), or synthesized (with the model name and whether it was local or remote) — and the same fact rides the `briefReady` notification and `GET /v1/agents/runs/{id}` as a machine-readable `synthesis` field.

**Configuration — `[agents]`, read from the profile-resolved TOML:**

`[agents]` follows the same profile layering as every other section: `nimbus.<profile>.toml` overrides only the keys it sets, and everything else comes from `nimbus.toml`. A user with `synthesis = "off"` in `nimbus.toml` keeps it under a profile whose file has no `[agents]` section. Switching *which* profile is active still requires a Gateway restart.

| Key | Default | Meaning |
|---|---|---|
| `synthesis` | `"local"` | `"off"` never attempts a rewrite — every brief is the deterministic render, regardless of `[llm]` settings. `"local"` attempts a rewrite only when the resolved provider is local (Ollama or llama.cpp); a resolved remote provider is refused outright, so nothing egresses by construction. `"allow-remote"` additionally permits a non-local provider, appending a `model`-class `egress_ledger` row (I29) before that call. An unrecognised value falls back to `"local"`, never widening to `"allow-remote"` on a typo. |
| `synthesis_timeout_ms` | `20000` | How long a synthesis attempt is raced against before it is abandoned as `timeout` and the deterministic render is used instead. Deliberately generous: briefs are fire-and-forget, so this does not gate a caller — it exists so a hung provider still yields a brief. The underlying provider call is not cancelled at timeout (no `AbortSignal` support), only abandoned. |
| `show` | none | A list of agent names the catalog should show (`nimbus catalog`). A name is the `name` column of `nimbus catalog agents` (`decisions`), which is not always the CLI command: `nimbus owners` is the agent `ownership` and `nimbus pre-mortem` is the agent `premortem`. An `agents.` prefix is accepted and ignored. Read from `nimbus.toml` and `nimbus.<profile>.toml` only. |
| `hide` | none | A list of agent names the catalog should list as hidden. Same name rules as `show`. |
| `visible` | none | **Set by a pack, not by you.** A pack layer may set `[agents] visible` to a list of agents (same name rules as `show`); the lists of all active packs are unioned. If no pack sets it, every agent is visible. A `visible` key in your own `nimbus.toml` is ignored, and `nimbus config explain` says so. |

**Agent visibility is presentation only.** It decides what `nimbus catalog` marks as shown or hidden, and nothing else: hiding an agent never refuses a call. `nimbus <agent>`, `agents.*` over IPC, the HTTP API, the MCP server, ChatOps and fleet jobs all answer for a hidden agent exactly as for a visible one. Precedence: the starting set is every agent, or the union of the packs' `visible` lists when any pack sets one. For each agent, the highest of your layers (`nimbus.<profile>.toml` over `nimbus.toml`) that names it decides; within one layer, `hide` beats `show`. A name that matches no agent is reported by `nimbus config explain`, not an error.

## `nimbus catalog`

```text
nimbus catalog [agents|connectors] [--json]
```

Lists the built-in agents and the connectors on this install, with short descriptions. Read-only; it calls `catalog.list` (LAN-forbidden; also on the desktop allowlist, which reads it for the agent pages) and touches no connector.

- With no subcommand it prints both lists. An unknown subcommand prints the usage and exits 1.
- The agents table has `name`, `shown`, `category` and `description`. `shown` reads `shown` or `hidden` per the visibility rules under [Team Intelligence](#briefs-about-code-and-teams) (`[agents] show`/`hide`, pack `visible`); a one-line summary of where the visibility came from comes first. Hidden agents are listed, not removed, and still run.
- The connectors table has `id`, `name` and `category`: the built-in connectors first, then extensions you installed and MCP servers you registered. Names for those two come from owner-added code, so control characters are stripped before printing, and a missing name prints `(no name)`.
- `--json` prints the raw result: `{ agents, connectors, visibility }` with no subcommand, `{ agents, visibility }` for `agents`, `{ connectors }` for `connectors`.

## `nimbus pack`

```text
nimbus pack list [--json]
nimbus pack show <id> | --file <path> [--json]
nimbus pack install <id> | --file <path>
nimbus pack remove <id>
```

A role pack is a curated settings layer (agent visibility, fleet jobs, defaults) for one role. The gateway must be running. All four verbs are refused over LAN and on a `--demo` root, and `show`, `install` and `remove` are CLI-only and not on the Tauri allowlist; `list` is also renderer-callable as `pack.list`, the one pack method on the allowlist. They act on the **active profile**.

- `list` prints the packs installed on the active profile (marking `update available` when the bundled copy differs from the installed one, and naming any pack whose layer was skipped and why) and the bundled packs you could install (`pm`, `devops`, `secops`, `developer`, `finops`). When nothing is installed and the list was read, it ends with one line naming them: `Tip: nimbus pack install <id> sets Nimbus up for a role: pm (Product), devops (DevOps), secops (SecOps), developer (Developer), finops (FinOps).` `--json` prints the raw result; its rows carry each pack's `roles` and `suggestedConnectors` (what [`nimbus init`](./getting-started.md#nimbus-init) builds its question and connector list from).
- `show` prints the exact prompt `install` would ask you, plus an `Installed:` line when the pack is already installed. It changes nothing. Pack-supplied text is shown visibly escaped, never raw.
- `install` asks under the `pack.install` approval and writes the pack as a layer under the profile. It needs a terminal on both stdin and stdout and has **no `--yes`**: it refuses `Refusing to install a pack in non-TTY mode`. Installing an identical pack again is `already installed`; a damaged or hand-edited layer file is offered as a repair. A delegate never approves it. Installing the DevOps pack turns on the on-call pushed brief ([`[oncall.push]`](./on-call.md#nimbus-oncall)): an OS toast, plus a ChatOps headline if `[oncall.push] chatops_namespace` is already set. `nimbus doctor` reports an available pack update.
- `--file <path>` installs a pack from a local file (at most 131072 bytes). A local-file pack is **refused in a production build** (`ERR_PACK_LOCAL_FILE_PRODUCTION`); only bundled packs install there.
- `remove` deletes the pack's layer without a prompt. Removing a pack that is not installed prints `not installed` and is not an error.

Errors print as `ERR_PACK_*: detail` and exit `1`; an unknown verb prints the usage and exits `2`.

**The Developer pack** (`developer`, 1.0.0) is presentation only: its one setting is `[agents] visible` = `why`, `impact`, `ownership`, `expert`, `catchup`, `conflicts`, `decisions`, `glossary`, the briefs a coding agent can call through the MCP read tools of `nimbus mcp-server`. It sets no fleet job, no source mapping and no push, and grants no write, connector enablement, credential or approval. Hiding is presentation only, so the other briefs still run.

**The SecOps pack** (`secops`, 1.0.0) is presentation only too: its one setting is `[agents] visible` = `security`, `posture`, `securityIncident`, `supplyChain`, `accessReview`, `depsUpdate`, `oncall`, `ownership`, `why`. It suggests the GitHub, AWS, Okta, Snyk, Semgrep, SonarQube, Wiz and GitGuardian connectors. It switches nothing on, because a pack may not: Amazon GuardDuty and AWS Security Hub ([`[aws_security]`](./security.md#aws-security-services-aws_security)), Trivy (`[trivy]`) and the supply-chain sources (`[supply_chain]`) are settings you write in your own file. The six security briefs stay with your own command line and desktop app, whatever a pack shows.

**The FinOps pack** (`finops`, 1.0.0) sets cost defaults, and nothing that sends. It sets:

- `[cost] internal_envs` = `ci`, `dev`, `test`, `staging`;
- two `[[cost.rule]]` rules: a line tagged `product` and `env` is allocated to them, and a line tagged only `product` gets that product;
- one `[[cost.report]]`, `prod-weekly` (`env = "prod"`, per week, `schedule = "0 8 * * 1"`).

It never sets a `[[cost.report.channel]]`, which a pack may not set, so `prod-weekly` sends nothing until you add a channel for it in your own file and run `nimbus cost report schedule prod-weekly`, whose workflow you approve. It suggests the Vantage, Kubecost, OpenCost, GitHub billing, OpenAI and Anthropic cost connectors. Your own values win as for every array: your own `[[cost.rule]]` blocks replace the pack's two rules whole, and your own `[cost] internal_envs` replaces its list. Your own `[[cost.report]]` blocks replace the pack's reports whole, so a channel naming `prod-weekly` is then refused ("no report named"); copy the pack's block into your file to keep it. Only one installed pack may set cost defaults: a second is refused `ERR_PACK_CONFLICT`. The install prompt lists these defaults under `Cost defaults:` beside the full text.

**What a pack never changes:** credentials (the Vault), network reach (no host or egress grant), approvals (the HITL gate and its action types) or your `nimbus.toml`. Your own file and profile layers still win over a pack, and the prompt marks a key `(your file overrides this)` when yours already sets it.

## `nimbus expert`

Answer "who on my team has the most context on this?" — returns a ranked list of people drawn from indexed PR authorship, review participation, Slack thread activity, and Linear/Jira ticket assignments. Each ranking comes with a confidence score and the underlying evidence.

```bash
nimbus expert src/billing/retry.ts
nimbus expert "payment retry logic"
nimbus expert --json src/billing/retry.ts
```

**Options:**

| Flag | Description |
|---|---|
| `--limit <n>` | Maximum number of ranked people to return (default: 5) |
| `--json` | Machine-readable JSON output (otherwise Markdown) |

**Output (Markdown):** ranked list of contributors, each with their evidence (e.g. *"authored 4 of the last 6 PRs touching this file, resolved 2 incidents tagged `payment-retry`"*) and any **gap notes** if the local index lacks the connectors or relations needed for a confident answer (e.g. "no GitHub connector authenticated", "no review history for this file").

**Read-only:** never triggers HITL, never makes a live API call — answered entirely from the local index.

---

## `nimbus impact`

Answer "if I change this, what breaks?" — reverse-dependency blast radius across five categories: services that import the affected module (via indexed code symbols and `depends_on` graph edges), pipelines that would rebuild (via `pipeline_run` items linked to the repo), dashboards pulling from affected data models (via `upstream_refs` graph edges), API endpoints exposed by the affected service (via the OpenAPI indexer's `api_endpoint → service` edges), and on-call rotations that own the affected services (via PagerDuty schedules). Five parallel sub-agents over the relationship graph.

```bash
nimbus impact src/billing/retry.ts
nimbus impact https://github.com/acme/payment-service/pull/312
nimbus impact lodash                                 # the folders that depend on a package
nimbus impact --json --service payment-service src/billing/retry.ts
```

**Options:**

| Flag | Description |
|---|---|
| `--service <id>` | Restrict the report to a single service id |
| `--json` | Machine-readable JSON output (otherwise Markdown) |

**A package** is named exactly as in `package.json`. The answer lists the folders under `[[filesystem.roots]]` whose `package.json` files depend on it, in any version, each folder once. A dependency that was removed from `package.json` can still be listed.

**Output (Markdown):** structured blast-radius report grouped by category (services / pipelines / dashboards / endpoints / on-call), with gap notes when the local index lacks a connector or relation needed for a confident answer.

**Read-only:** never triggers HITL, never makes a live API call. Built entirely on the Phase 3 relationship graph substrate — no new connectors required.

---

## `nimbus why`

Answer "why is this line/file the way it is?" — six parallel lanes over the local relationship graph: authorship (who last touched the line and when), pull request (the PR that merged it), ticket (the issue it resolves), discussion (Slack/Teams messages mentioning the commit, PR, or ticket), driver/what-drove-it (a temporally correlated incident within a 48h window — never a causal claim), and downstream (reverse `depends_on` edges from the file's indexed symbols). `<ref>` is a `path[:line]` (e.g. `src/billing/retry.ts:42`), a bare symbol name resolved against indexed code symbols, **or a pull-request URL** — resolved against the index alone (`agents.why`'s `{ prUrl }` arm), so it needs no local checkout and works for a repo you have never cloned. `--line` overrides a line number embedded in a path `<ref>`; it has no meaning for a URL. A lane with nothing to show degrades to a gap note naming the missing connector or graph relation rather than going silent — except on the PR-URL arm, where the authorship and downstream lanes are file/line lanes by nature and stay silent with no gap note (a `prUrl` question never had a file/line subject for them to report as missing). The rendered subject line says so in one sentence: *"Asked about a change: authorship needs a line (`nimbus why <file>:<line>`), and downstream impact is `nimbus impact <url>`."*

```bash
nimbus why src/billing/retry.ts:42
nimbus why retryPayment --peek
nimbus why src/billing/retry.ts --line 42 --json
nimbus why https://github.com/acme/web/pull/482
```

**Options:**

| Flag | Description |
|---|---|
| `--line <n>` | Line number, overriding any `:line` suffix on `<ref>` |
| `--peek` | Sub-300ms one-liner via `agents.whyPeek` instead of the full six-lane brief: author · short SHA · date · commit subject · PR # · ticket key. **Path/symbol `<ref>` only** — `agents.whyPeek` has no PR-URL arm, and the CLI hard-fails (`--peek takes a path or symbol, not a pull request URL`) before dispatching rather than sending a URL it cannot answer |
| `--json` | Machine-readable JSON output (otherwise Markdown / a one-line string for `--peek`) |

**Output (Markdown):** one section per lane with its findings, plus gap notes for any lane that couldn't answer confidently (e.g. "no blame available for this line", "Nothing in the index links a pull request to the commit it was merged as. (Nimbus records it when the GitHub connector syncs a merged pull request: run `nimbus connector sync github` for this repository.)"). A gap note says what the index does not hold and, in brackets, what you can do about it, or that there is nothing to do. The downstream lane currently degrades to a gap note on most real indexes — Nimbus records which package of a workspace depends on which, not which function or file uses another. On the PR-URL arm, a URL that does not resolve to an indexed pull request renders as a one-line miss rather than a full brief. `--peek --json` returns the full `agents.whyPeek` payload (subject, author, commit, PR, ticket) rather than the one-line summary string, including `hasMore: true` whenever the full six-lane agent would surface findings beyond what author/PR/ticket already cover (a mentioning message, a `depends_on` edge, or a `correlates_with` deployment).

**Read-only:** never triggers HITL, never makes a live connector API call — answered from the local index and relationship graph, with one exception: an unblamed line triggers a single, cached, root-fenced local `git blame` subprocess (via `ensureBlameLine`), scoped to a configured `[[filesystem.roots]]` repo, bounded by a 20s timeout, and cached forever after in `git_blame_line`. This is a local git read, not a connector dispatch.

---

## `nimbus owners`

The read surface over the git-blame-derived ownership graph (schema **V51**): ranks who wrote a file or directory's lines, recency-weighted, and rolls a repository root up to the `[ci.service.<id>]` it is bound to. With no argument it prints a coverage summary (last-pass timestamp, roots/files covered, services bound).

**The ranking is authorship-derived ownership, not accountability.** It answers "who wrote this," from `git blame`, not "who is responsible for approving a change to it." CODEOWNERS, code-review data and on-call rotations are not factored into it, so it is a starting point for who to ask — never an approval list. Every brief says so explicitly via an unconditional gap note.

**CODEOWNERS and the service's team (Phase 8 S1d-2).** For a path, a `### CODEOWNERS` section follows the ranking. It shows the owners the repository's CODEOWNERS assigns, with the rule's line, or says why there is no answer: `explicitly unowned (CODEOWNERS line N)`, `no rule in CODEOWNERS matches this path`, `the repository has no CODEOWNERS`, `not fetched yet (the GitHub or GitLab sync fetches it)`, `not fetched: CODEOWNERS is fetched only for repositories a declared service lists`, `could not be fetched: <detail>`, `CODEOWNERS is fetched only from GitHub and GitLab` or `no GitHub or GitLab repository is known for this root (the ownership pass binds an origin of the form owner/name)`. A directory is matched as a directory, so `/src/` owns `src`. A repository bound to several services lists them all (`Rolls up to one of several services: …`) instead of picking one. The `Rolls up to service` line names the service's owners with their source (`— owner group:default/payments-team (catalog-info)`); `--service` shows that line too. `nimbus ask "who owns <file>?"` answers from the same lookup through the `who_owns` tool. `who_owns` is offered only where the Mastra agent runs (with a remote model vendor), as `oncall_now` is; on the local-router path (`[llm].prefer_local`) there are no tools.

```text
Usage: nimbus owners [<path>] [--service <name>] [--json] [--refresh]
  <path>       a file or directory inside a configured git-aware root
  --service    a [ci.service.<id>] service id
  (no args)    ownership coverage summary
```

```bash
nimbus owners
nimbus owners src/billing/retry.ts
nimbus owners src/billing
nimbus owners --service billing
nimbus owners --refresh
nimbus owners --json
```

**Options:**

| Flag | Description |
|---|---|
| `<path>` | A file or directory inside a configured git-aware root (either a `[[filesystem.roots]]` block or a `nimbus index add` registration). Resolves to the nearest graph entity; a path with no owners still routes to its parent directory so a one-committer file isn't a dead end. Mutually exclusive with `--service`. |
| `--service <name>` | Look up the owners of a bound `[ci.service.<id>]` service directly, instead of a path. Mutually exclusive with `<path>`. |
| `--json` | Machine-readable JSON output (otherwise Markdown). |
| `--refresh` | Run an on-demand derivation pass now (`ownership.refresh`), then print the (possibly updated) brief. Fails if a pass is already running. |

Like `nimbus glossary`, `nimbus owners` **hard-rejects** an unrecognised flag rather than ignoring it — a typo'd `--srevice` would otherwise silently fall through to a whole-repo coverage summary that looks like a successful answer to a different question. `<path>` and `--service` together are also rejected, not silently resolved by picking one.

**Output (Markdown):** the requested target's ranked owners (each with a recency-weighted share and a resolved-person-or-git-email label), the parent directory's owners as a fallback lane, the service the containing root rolls up to (if any), and the coverage summary. Gap notes explain a `0`-coverage result (no git-aware roots configured, the pass hasn't run yet, the path is outside every configured root, `[ownership].ignore_globs` excluded it) rather than looking broken, plus the standing authorship-vs-accountability disclaimer described above.

**Configuration — `[ownership]` in `nimbus.toml`:**

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Run the background derivation pass at all. Like `[glossary]` and `[decisions]`, this opens no network surface — it reads the local `git_blame_line` index and writes local graph edges — so it defaults on. |
| `half_life_days` | `365` | Recency half-life for blame-line weighting: a line blamed today counts more than one blamed a half-life ago. |
| `min_share` | `0.05` | An owner below this recency-weighted share of a path is dropped from the emitted set (but still counted toward the true total). |
| `max_owners_per_path` | `10` | Cap on owners emitted per path; the true count above the floor is kept on the entity's metadata and reported as a truncation fact. |
| `ignore_globs` | a default list of lock files, `vendor/`, `node_modules/`, `dist/`, `build/`, minified/generated/snapshot files | Root-relative globs excluded from aggregation. `git log --name-only` consults no exclude list on its own, so an unfiltered lock file would otherwise hand a directory to whoever last ran the installer. An explicit `[]` disables filtering entirely. |
| `debounce_ms` | `30000` | How long a burst of connector syncs coalesces before triggering one pass. |

**Read-only (normal lookup):** never triggers HITL, never makes a live connector API call, never calls `connectors.dispatch` — a plain `nimbus owners` reads only the already-indexed `git_blame_line` table and calls no model. Zero `egress_ledger` rows. `--refresh` is different: it invokes `ownership.refresh`, which clears and re-derives every ownership edge — local write-class maintenance, not a live connector call, but not read-only either.

**Exit codes:** `1` = gateway not running; `2` = agent error (timeout or a malformed `agents.ownership` response).

---

## `nimbus pre-review`

A read-only "lint-plus" brief for a pull request or merge request already in the local index (Phase 10 *Automated PR pre-review*). It answers "in this repository, what usually changes with what this PR changes, and what did I ask for last time": the paths this repository's merged PRs usually changed beside the areas this one touches, your own past review notes on those PRs, and (GitHub) how large this one is against them. No model, no network call, nothing posted. Every statement is a correlation in merged history ("In 7 of 9 merged pull requests that changed `src/index/`, `docs/architecture.md` also changed. This pull request does not change it."), never a rule, and the `## Gaps` section says what the index cannot see (only your own GitHub reviews are indexed; no inline comments; no per-path owners).

```text
Usage: nimbus pre-review <pr-url> [--json]
```

```bash
nimbus pre-review https://github.com/acme/app/pull/42
nimbus pre-review https://gitlab.com/acme/app/-/merge_requests/7 --json
```

| Flag | Description |
|---|---|
| `<pr-url>` | Required. The PR or MR URL, resolved against the local index (any forge, self-hosted included). A URL that is not indexed, is ambiguous, is not a PR or is not http(s) is an error naming the reason; sync the forge first (`nimbus connector sync <service>`). |
| `--json` | Print the gateway reply (`{ markdown, brief }`) instead of the Markdown. |

**Exit codes:** `0` = brief printed; `1` = the gateway refused (an unresolved URL, a connection that did not declare its kind) or is not running; `2` = usage error.

---

## `nimbus preflight`

Blast-radius preflight before a change lands: asks each paired downstream owner in a namespace to run their own verification against your candidate ref, then merges the answers. Each downstream owner approves the request behind their own HITL gate (invariant `I24` / static `D18`), so the call waits for people: up to 40 minutes for each peer, all peers at the same time. How long a downstream owner has to answer is their own setting ([How long each side waits](./team.md#how-long-each-side-waits)); a peer whose owner did not answer is listed under Gaps with "nobody answered in time", never as a refusal.

```bash
nimbus preflight src/billing/retry.ts --namespace project:zurich
nimbus preflight src/billing/retry.ts --namespace project:zurich --strict
nimbus preflight src/billing/retry.ts --namespace project:zurich --json
nimbus preflight approve req_8f3c21
nimbus preflight deny req_8f3c21
```

**Options:**

| Flag | Description |
|---|---|
| `--namespace <ns>` | **Required.** The published namespace whose downstream owners are asked |
| `--strict` | Also exit non-zero when coverage is incomplete (a downstream declined, did not answer in time, is not configured, or is unreachable) |
| `--json` | Machine-readable JSON output (otherwise Markdown) |

**Sub-commands:** `nimbus preflight approve <request-id>` and `nimbus preflight deny <request-id>` answer one request that a colleague sent to you. [`nimbus team listen`](./team.md#nimbus-team-listen) shows such a request with the command it would run on your computer. Exit code `1` when no such request waits (already answered, timed out, or whoever asked is gone). A ref that is called `approve` or `deny` cannot be the first argument; write it as `refs/heads/deny`.

**Exit code:** non-zero if any downstream's verification failed; with `--strict`, also non-zero on incomplete coverage. Useful as a CI gate.

**`nimbus deploy preflight` is a different command** — that one runs the local pre-deploy checks for a service; see [`nimbus deploy preflight`](./ci-cd.md#nimbus-deploy-preflight).

---

## `nimbus changelog`

The fifteenth built-in agent: a Markdown changelog assembled entirely from the local index over a time window, for a single configured service or across all of them. Four categories: merged pull requests and incidents opened window on real event fields (`metadata.merged_at`, `metadata.opened_at_ms`) rather than `item.modified_at` ("last touched", not "when it happened"); deployments (a successful CI run whose title matches the deploy pattern, unioned with annotated deploys from `POST /v1/deployments`) and incidents resolved use `item.modified_at` deliberately, on the same basis `nimbus metrics dora` already uses for resolution time. Dependency updates and configuration changes have no indexed item type and are disclosed unconditionally in `## Gaps` rather than silently omitted.

```bash
nimbus changelog
nimbus changelog --since 14d
nimbus changelog --service payments --format slack
nimbus changelog --json
```

**Options:**

| Flag | Description |
|---|---|
| `--since <duration>` | Lookback window (default: `7d`); accepts `<n>d` / `<n>h`, etc. Capped at **90 days** by `agents.changelog` — a longer window parses locally and is then refused by the gateway. |
| `--service <id>` | Restrict to one `[ci.service.<id>]` service (repos + PagerDuty ids + deploy pattern). Naming a service `nimbus.toml` does not define is not an error — every scoped query correctly matches nothing, and the brief says so in `## Gaps` rather than reading as a quiet week. Omitted: every service, using the shipped default deploy pattern `^[Dd]eploy`. |
| `--format <markdown\|slack\|plain>` | A text transform over the brief's own Markdown (default `markdown`) — never a re-render from the typed findings, so a synthesized rewrite's prose survives the transform. |
| `--json` | Print the typed findings instead of the brief. Each finding line carries `groupKey` and `itemIds` (every member's item id). |

**Output (Markdown):** `# Changelog`, a preamble stating the window and the scoped service (or "all services"), then `## Merged Pull Requests`, `## Deployments`, `## Incidents Opened`, `## Incidents Resolved` — each rendered even when empty (`_None in this window._`), because a missing heading and an empty one say different things — followed by the reserved `## Gaps` section, which is never empty: it always carries the unconditional dependency-updates/config-changes disclosure, and additionally names any merged pull request on a non-GitHub forge (a merged GitLab MR is listed once it carries `metadata.merged_at`, but one merged before the synced event window has none, and Bitbucket never records a merge time — the same substrate gap `nimbus stats` reports as `incomplete_merge_data`), and any `--service` bound to no repos and no PagerDuty ids.

**Entry lists are capped at 50 per category**, so a 500-PR window is not handed wholesale to the synthesis model. `counts` (visible via `--json`) always carries the true pre-cap total per category, so the truncation is recoverable — a window with 53 merged PRs and a 50-entry list means 3 were dropped, not lost.

**Read-only:** never triggers HITL, never makes a live connector API call. Not reachable over the local HTTP API, nor as an MCP tool, nor from ChatOps — `agents.changelog` is served on the local IPC socket and is on the Tauri `ALLOWED_METHODS` allowlist (I7, since the role-packs desktop change), so the CLI and the desktop are the only surfaces a *user* can reach it from; the external exclusion is a sequencing decision (letting the shape settle against one consumer before it is committed across every external surface) rather than a side-effect or dossier concern like the other excluded agents. The gateway's own `nimbus fleet` scheduler is the one other caller, and it is not an exception to that reasoning: a fleet job is owner-configured in advance and runs in-process, never an arbitrary network caller. It **is** therefore eligible for `nimbus fleet` — an unattended weekly changelog produced on idle hardware is close to the feature's own stated purpose, and it is a pure read with no side effects.

---

## `nimbus ghost`

Who among your paired teammates knows this file: those whose recent pull requests, issues, incidents or commits name it, the one with the most to say first, so you know who to ask before you start. No message is ever sent; this is a read-only suggestion surface.

```bash
nimbus ghost src/auth/session.ts
nimbus ghost src/auth/session.ts --json
nimbus ghost src/auth/session.ts --namespace project:zurich
```

**Options:**

| Flag | Description |
|---|---|
| `--namespace <n>` | Ask in this published namespace only; repeat it for more (default: every namespace a teammate has answered in before, so the first question after pairing has to name one) |
| `--json` | Machine-readable JSON output (otherwise Markdown) |

**What counts:** a teammate's gateway shares the title and the first 280 characters of its newest 50 items per namespace. An item counts when they hold the file's whole name, in capital or small letters, and any folders written in front of it are the file's own. For `src/auth/session.ts`, both `session.ts` and `auth/session.ts` count; `billing/session.ts` and `session.tsx` do not. A whole path from another machine or a server (`/home/bob/acme/src/auth/session.ts`) counts when it ends in all of the file's folders, since the folder above them may have another name there; a file at the top has no such folder, so for `README.md` the path has to hold the indexed folder's own name or be a link to the file's page at a code host. A name without a dot is compared as written, and one in small letters, such as `build`, counts only behind its folder (`scripts/build`). A pull request that changes the file without naming it is not found.

**Output (Markdown):** the teammates, each with a rank (how much their index says about the name; `low` when it gives no rank) and up to five titles, the newest first, and a gap note for each teammate who could not be asked or refused. Commits are left out, and a gap note counts them, when no code indexed on this machine has the file: they may be about code that is gone.

**Read-only:** never triggers HITL, never sends a message, never makes a live API call. Paired teammates are asked for their recent items in a namespace, without a word about the file, and their own consent gate (I17) decides what to share. Only the teammates whose items name the file are then sent that name, never its path, to rank it; their gateway answers with the rank alone and does not ask them. Two kinds of question ask no teammate at all, and the brief says so: a file named by its page on a code host, as a browser does (I36), and a [night sweep](./fleet.md#sweep-jobs-sweep-max_subjects-path_prefix).

---

## `nimbus conflicts`

Before you edit a file: the recent pull requests, tickets and commits of your paired teammates that name it, so you can see whether somebody is already working on it. What counts is the same as for [`nimbus ghost`](#nimbus-ghost).

```bash
nimbus conflicts src/auth/session.ts
nimbus conflicts src/auth/session.ts --json
nimbus conflicts src/auth/session.ts --namespace project:zurich
```

**Options:**

| Flag | Description |
|---|---|
| `--namespace <n>` | Ask in this published namespace only; repeat it for more (default: every namespace a teammate has answered in before, so the first question after pairing has to name one) |
| `--json` | Machine-readable JSON output (otherwise Markdown) |

**Output (Markdown):** one line per pull request, ticket or commit, the newest first; gap notes if a peer is unreachable. A teammate's answer does not say whether a pull request is still open or whose ticket it is, so look at the item itself before you rely on it. That holds for `--json` too, where `collisionType` keeps its names (`open_pr`, `assigned_ticket`, `recent_commit`). Branches are not indexed, so none are listed.

**Read-only:** never triggers HITL, never makes a live API call. Paired teammates are asked for their recent items in a namespace; nothing tells them which file you mean.

**Asked by something else than the command line:** `ghost`, `conflicts` and `huddle` ask in the same namespaces when an assistant (the MCP tools `getPeerContext`, `findConflicts` and `getTeamHuddle`), the HTTP API, a chat channel or a night job asks, and a chat channel then shows the teammates' titles to everyone in it.

---

## `nimbus huddle`

Team-scoped morning briefing aggregating each teammate's recent PRs, tickets, and incidents from across paired peers — a status summary without manual reporting.

```bash
nimbus huddle
nimbus huddle --since 86400000
nimbus huddle --json
nimbus huddle --namespace project:zurich --json
```

**Options:**

| Flag | Description |
|---|---|
| `--since <ms>` | Lookback window in milliseconds (default: 86400000 = 24 h) |
| `--namespace <n>` | Ask in this published namespace only; repeat it for more (default: every namespace a teammate has answered in before, so the first question after pairing has to name one) |
| `--json` | Machine-readable JSON output (otherwise Markdown) |

**Output (Markdown):** one section per teammate, each listing the pull requests, tickets and incidents that changed in the window, open or closed; gap notes if a peer is unreachable.

**Read-only:** never triggers HITL, never makes a live API call.

---

## `nimbus janitor`

Answer "is this cloud resource still in use by a teammate?" — asks each paired teammate's gateway whether its index mentions the resource, and how recently, and proposes a cleanup only when every teammate answered and none mentioned it inside the window. It does not look at the cloud provider, and it does not read your own index — your own notes and tickets are the likeliest to mention the very resource you are about to clean up. A teammate that cannot be asked, or answers with an error or something unreadable, is a gap, never "not seen".

```bash
nimbus janitor arn:aws:s3:::legacy-reports
nimbus janitor legacy-reports --idle-days 30
nimbus janitor legacy-reports --cleanup aws.s3.bucket_delete
nimbus janitor legacy-reports --allow-gaps --json
```

**Options:**

| Flag | Description |
|---|---|
| `--idle-days <n>` | Idle threshold in days (default: 14); must be a positive integer |
| `--cleanup <action.type>` | Propose a cleanup action of this type. The action still passes the local owner's HITL gate before it executes — the brief itself never deletes anything |
| `--allow-gaps` | Report a verdict from the teammates who did answer, even when some could not be asked or answered unreadably (default: any gap withholds the proposal) |
| `--json` | Machine-readable JSON output (otherwise Markdown) |

**Output (Markdown):** one verdict — idle across N teammates (with the `--cleanup` command when given), still in use (each teammate who mentioned it, and how many days ago), proposal withheld, or no teammate's answer to go on — followed by a `## Gaps` section naming every teammate that could not be used, and why.

**Read-only until approved:** the brief itself makes no writes; any `--cleanup` action is an ordinary `nimbus run` write, gated by HITL like every write (invariant `I2`).
