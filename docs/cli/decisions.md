# Glossary, decisions and preparation

What the team's words mean, what was decided and why, what could go wrong before a change, and your own record for a review. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

These briefs follow the settings that every brief shares: a local model may rewrite them into prose (`[agents] synthesis`, see [Briefs about code and teams](./briefs.md#briefs-about-code-and-teams)), and `[persona]` sets their [tone](./configuration.md#tone-and-personal-preferences).

## `nimbus glossary`

Turn terminology the team already uses — but has never written down — into a queryable glossary, extracted entirely from the local index. `nimbus glossary` with no argument prints terms sorted by frequency; `nimbus glossary <term>` prints the team's consolidated definition, resolved against an exact term match, then a known synonym, then (on a miss) a "did you mean" list of near-misses. Candidates are mined deterministically from indexed titles/bodies (5 surface-form families — acronyms, backticked tokens, PascalCase identifiers, hyphenated compounds, capitalized phrases) and require evidence across at least `min_doc_freq` (default 3) source items before a term is considered; a local LLM then consolidates or vetoes each candidate.

Extraction normally runs as a background pass, debounced after a successful connector sync (`[glossary]` in `nimbus.toml`, default on); `nimbus glossary` with no mutating flag only reads the already-materialized `glossary_term` table. `--refresh` and `--rebuild` drive an on-demand pass instead of waiting for the next sync.

```bash
nimbus glossary
nimbus glossary CDR
nimbus glossary --limit 50 --json
nimbus glossary --refresh
nimbus glossary --rebuild
nimbus glossary --rebuild --yes
```

**Options:**

| Flag | Description |
|---|---|
| `--limit <n>` | Cap the number of terms/entries returned |
| `--json` | Machine-readable JSON output (otherwise Markdown) |
| `--refresh` | Run an on-demand incremental pass now, then print the (possibly updated) brief. Fails with `ERR_GLOSSARY_PASS_RUNNING` if a pass is already in flight. |
| `--rebuild` | Truncate every consolidated/pending glossary term and re-derive. Without `--yes`, prints a count of what would be deleted plus a sample of the highest-scoring terms and exits without touching anything. **One `--rebuild` runs exactly one bounded pass** (`SCAN_BATCH_LIMIT` items scanned, `max_new_terms_per_pass` terms consolidated — 25 by default) — it does not re-derive the whole glossary in one shot; the rest comes back incrementally over subsequent connector syncs or further `--refresh`/`--rebuild` runs. |
| `--yes` | Required alongside `--rebuild` to actually run the destructive rebuild. |

`--refresh` and `--rebuild` are mutually exclusive. A pass can take several minutes (up to `max_new_terms_per_pass * consolidate_timeout_ms`, ~12.5 minutes at defaults); on a TTY, progress prints in place as `consolidating <done>/<total>` and is suppressed for piped/redirected output. On completion, up to three summary lines are written to **stderr** (never stdout, so `--json`'s stdout stays JSON-only): a base line reporting new/upgraded term counts, a warning if a local LLM was configured but never answered and terms were deferred to retry (Ollama not running), and a line naming (up to 10, with a count of any remainder) any previously snippet-defined term vetoed during an upgrade.

**Output (Markdown):** with no argument, a frequency-sorted term list with coverage stats (how many terms are consolidated vs. still pending). With `<term>`, the consolidated definition, first-seen / last-seen dates, up to 5 top sources, and known synonyms/near-misses; gap notes explain an empty or partially-built glossary (no pass has run yet, every candidate fell below the frequency floor, consolidation is still in progress) rather than looking broken.

**Definition provenance.** A definition's `definitionSource` is `"llm"` (the local model consolidated it from source snippets), `"snippet"` (no LLM was available at consolidation time, so the verbatim sentence containing the term was used instead — honest and attributable, but not synthesized), or `"manual"` (a human authored it directly in `nimbus.toml` — see **Authoring and correcting terms manually** below). The background pass consolidates through a local model whenever `[glossary].use_llm` is true (the default) and one is available (Ollama or llama.cpp); with neither running, or `use_llm = false`, it produces snippet-sourced definitions instead. A snippet-sourced definition is not permanent: a later pass automatically re-consolidates it once a local LLM becomes available, using a reserved share of that pass's budget so a large backlog of new terms cannot starve upgrades indefinitely. A manual definition never auto-consolidates — it changes only when you edit `nimbus.toml`.

**Enabling the LLM can remove terms you've already seen.** Snippet mode has no veto path, so a glossary built without a model can accumulate terms nothing has ever judged. The upgrade path above puts those same terms in front of a real model for the first time, and a term the model vetoes is removed from the glossary (it survives internally as `vetoed`, and returns only if a later `--rebuild` re-derives it). `--refresh` names up to 10 terms vetoed this way in its stderr summary — plus a count of any remainder beyond that (`VETOED_TERMS_REPORTED`), so the total is never silently dropped — but a user who only reads the terminal output between runs, or consumes the glossary via search/`nimbus ask`, will not see that line unless they run `--refresh` themselves.

**Authoring and correcting terms manually.** A term does not have to come from mining. Add entries under two flat blocks in `nimbus.toml`:

```toml
[glossary.terms]
CDR = "Change Data Record — the durable event our pipeline emits on every row mutation."
"node.js" = "Our shorthand for the Node runtime services, as opposed to the Python worker fleet."

[glossary.synonyms]
"Change Data Record" = "CDR"
```

**Entries must sit under exactly these two headers — `[glossary.terms]` and `[glossary.synonyms]`.** This is a deliberately dependency-free line-based TOML parser, not a general-purpose one: a dotted key written directly under `[glossary]` (`[glossary]` with `terms.CDR = "…"` on its own line) is valid TOML, but this parser does not read it. That entry is now reported by name as a skipped/rejected entry in `--refresh`'s stderr summary (`packages/gateway/src/config/nimbus-toml-glossary-terms.ts`) rather than silently dropped — but the fix is to move it under `[glossary.terms]`, not to rely on the warning appearing. **A definition must be a single line — `"""` triple-quoted block strings are not supported** and are also reported as a skipped entry rather than silently dropped; write the definition as one quoted line, however long.

An authored entry is upserted straight to a consolidated, `definitionSource: "manual"` term the moment the config is next read — no LLM call, no pending queue, no `min_doc_freq` evidence requirement. On a key collision with a mined term, the authored definition **wins** unconditionally, and it sorts ahead of every mined term in `nimbus glossary`'s list output and near-miss suggestions regardless of score. `[glossary.synonyms]` aliases resolve only to an authored term — pointing one at a mined term is rejected and reported the same way as a misplaced entry.

**The edit-then-`--refresh` loop:** config is re-read at the start of every pass (not cached from gateway startup), so editing `nimbus.toml` and running `nimbus glossary --refresh` applies the change immediately — no gateway restart needed. To remove an override, delete its line from `[glossary.terms]` and run `--refresh` again: the row is **demoted, not deleted**, back to `status='pending'`. A term with real mined evidence (`doc_freq >= min_doc_freq`) then re-enters the ordinary consolidation queue and comes back with a mined definition over subsequent passes (subject to the same per-pass cap as any other pending term, not necessarily the very next one), while a pure invention with no mined evidence sinks below the floor and disappears from the glossary for good.

A manual row is exempt from being demoted or vetoed by the reconciliation sweep — a human assertion outranks a doc-frequency floor — but **not** exempt from having its statistics (`doc_freq`, `top_sources`) refreshed by that same sweep, so an authored term's cited sources still self-heal as the underlying threads are edited or deleted.

**Term-key normalization is not exact-string round-tripping.** The key you write (`CDR`, `node.js`) is normalized the same way a mined surface form is — casefolded, de-pluralized, backticks stripped — before it becomes the term's lookup key, and `depluralize()` still strips a trailing plural `s` outside of dotted identifiers: `"https"` normalizes to `"http"` and `"kubernetes"` to `"kubernete"`. That is a pre-existing, deliberate limitation of the shared normalizer (an acronym allowlist would be needed to fix it, and a general "consonant + s" rule was measured to break the normalizer's own headline case, `"SLOs"` → `"slo"`) — only dotted identifiers like `node.js` are exempted from it, not every acronym. What a user actually **sees**, though, is unaffected: `display_term` always preserves the exact key you wrote in `nimbus.toml`, so `nimbus glossary` prints `"node.js"` and `"CDR"` verbatim regardless of what the internal term key normalizes to.

**Read-only:** never triggers HITL, never makes a live API call — the extraction pass calls only the local LLM (when configured), and the `nimbus glossary` read path is pure SQLite. Zero `egress_ledger` rows.

**Exit codes:** `1` = gateway not running; `2` = agent error (timeout or a malformed `agents.glossary` response). An unknown term is not an error — it returns a "did you mean" brief of near-misses.

---

## `nimbus decisions`

The third member of the implicit-knowledge triad (after `nimbus why` and `nimbus glossary`): recovers decisions buried in Slack/Discord/Teams messages, Notion/Confluence/Obsidian pages, and Linear/Jira/GitHub/GitLab issues — statements of the form "we decided X because Y, alternatives were Z" — and corroborates each one against downstream PRs, commits and ADRs already in the local relationship graph. `nimbus decisions` prints a chronological, confidence-scored list read straight from the already-materialized `decision_record` table; it never calls a model on the read path.

Extraction normally runs as a background pass, debounced after a successful connector sync (`[decisions]` in `nimbus.toml`, default on). `--refresh` and `--rebuild` drive an on-demand pass instead of waiting for the next sync.

```bash
nimbus decisions
nimbus decisions --since 30d --service billing
nimbus decisions --explain --min-confidence 0.5
nimbus decisions --refresh
nimbus decisions --rebuild --yes
nimbus decisions --json
```

**Options:**

| Flag | Description |
|---|---|
| `--since <duration>` | Only decisions decided on/after `now - <duration>` (`ms\|s\|m\|h\|d\|w`, e.g. `90d`, `2w`). Defaults to `90d`. |
| `--service <name>` | Filter to decisions matched by either of two routes: the repository a corroborating PR/commit touches, or the source ticket's project key (Jira/Linear). Matching is on normalized tokens, not substrings — `--service bill` does not match `billing`. `--explain` labels which route fired; the brief reports how many decisions matched neither. |
| `--min-confidence <0..1>` | Drop any decision scoring below this. When omitted, the floor is `[decisions].min_confidence` (default `0.3`); an explicit value always wins, including `--min-confidence 0` for no floor at all. |
| `--explain` | Print the four confidence terms (`cue_strength`, `corroboration`, `source_authority`, `completeness`) and the matched cue text for every decision. |
| `--json` | Machine-readable JSON output (otherwise Markdown) |
| `--refresh` | Run an on-demand pass now, then print the (possibly updated) brief. Fails with `ERR_DECISIONS_PASS_RUNNING` if a pass is already in flight. |
| `--rebuild` | Clear the decision store — **including every `vetoed` row** — reset the pass's place and the `[sources]` catch-up cursors, and re-mine from scratch. Without `--yes`, prints a warning and exits without touching anything: a veto is a judgement already spent, and a rebuild re-asks the model about every previously rejected candidate. |
| `--yes` | Required alongside `--rebuild` to actually run the destructive rebuild. |

`--refresh` and `--rebuild` cannot be combined. A pass can take several minutes (bounded by `max_llm_calls_per_pass` sequential local-model calls); on completion, a one-line summary is written to **stderr** (never stdout, so `--json`'s stdout stays JSON-only): counts of extracted/upgraded/no-model rows. If discovery stopped on its internal batch bound with source items still unscanned, that same line says so explicitly and re-running resumes from where it stopped — a pass never silently reports success over a partial scan. Unlike `nimbus glossary`, a decisions pass reports no mid-pass progress — there is no `decisions.passProgress` notification.

**If `--refresh` or `--rebuild` keeps failing with `ERR_DECISIONS_PASS_RUNNING`, restart the gateway (`nimbus stop && nimbus start`).** A pass has no timeout and no cancellation: it awaits the local model one candidate at a time, and neither shutdown nor a later request can interrupt a call already in flight. A model that hangs therefore leaves the pass marked as running for the life of the gateway process, and every subsequent on-demand pass is refused. A restart clears it, and no work is lost — extraction resumes from the persisted watermark. Bounding the model call properly requires an abort signal the LLM layer does not yet carry (the same limit `nimbus glossary` has); it is deferred rather than papered over, and the code says so at `packages/gateway/src/decisions/decision-llm-adapter.ts`.

**Output (Markdown):** a chronological list, each entry showing the confidence score, decided-at date, statement, rationale, alternatives, evidence (source item plus any corroborating PR/commit/ADR), and a `⚠ no ADR found` marker when `has_adr` is false. Gap notes explain an empty or partially-built list (no pass has run yet, candidates are still awaiting extraction, decisions matched neither service route) rather than looking broken.

**Two honest limits, stated in every brief — not optional polish:**

- **Body cap.** This pass reads `item.body` directly (`decisions/decision-extract/discovery.ts` `scanDelta`), so prose-heavy item types (e.g. `confluence:page`, `notion:page`) are visible up to their 16 KiB cap, not the old flat 512 characters — a decision stated deep in a long Confluence/Notion page is no longer structurally invisible the way it once was. Everything else is still capped at 512, since only prose-heavy types get the wider `item.body` cap. (The embedding pipeline is a separate surface: it deliberately still reads the 512-character `body_preview`, unchanged and intentional, so semantic search recall over long documents is unaffected by this.) Recall is capped, not complete.
- **Confidence reaches 1.0.** The corroboration term used to reserve its top score for `migration`/`iac` evidence, which nothing emits, so total confidence capped at `0.86` and every brief said so. Since #1307 it gives full corroboration to PR or commit evidence, which the pass does emit (`source` stays excluded, since every decision has one), so a maximally corroborated decision scores `1.0`, and `confidence-ceiling.test.ts` fails if a weight or an emitted kind changes that. A decision still stored with a score from the old scale reads lower until a later pass rescores it; the brief counts those rows in `## Gaps` and `--refresh` rescores them at once.

**Definition provenance.** A decision's `extractionSource` is `"llm"` (a local model structured it into statement/rationale/alternatives) or `"snippet"` (no local model was available at extraction time, so the matched sentence itself became the statement, with no rationale or alternatives). A snippet-sourced row is not permanent: a later pass automatically upgrades it once a local LLM is available, using a reserved share of that pass's budget so a large backlog of new candidates cannot starve upgrades indefinitely.

**Configuration — `[decisions]` in `nimbus.toml`:**

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Run the background extraction pass at all. Extraction opens no network surface — it reads the local index and writes local rows — so, like `[glossary]` and unlike `[briefs]`, it defaults on. |
| `use_llm` | `true` | Extract via a local model (Ollama or llama.cpp). `false` keeps the cheap deterministic cue-mining pass but forces every candidate into snippet mode, sparing a laptop the sequential local-model calls. |
| `min_confidence` | `0.3` | The `nimbus decisions` read-path floor when `--min-confidence` is omitted: decisions scoring below it are not listed. An explicit `--min-confidence` overrides it (pass `0` to see everything). Re-read per command, so an edit applies without restarting the gateway. Extraction itself is unfiltered — every candidate is stored with its score, so raising or lowering this changes what you see without re-running a pass. |
| `max_llm_calls_per_pass` | `25` | LLM calls per pass (sequential), split between new pending candidates and snippet-row upgrades. |
| `debounce_ms` | `30000` | How long a burst of connector syncs coalesces before triggering one pass. |
| `retry_cooldown_ms` | `60000` | Cooldown before a failed (unparseable) extraction is retried, preventing a permanently-unparseable high-priority candidate from starving lower-priority ones. |

**Read-only:** never triggers HITL, never makes a live connector API call, never calls `connectors.dispatch` — the extraction pass calls only the local LLM (when configured and available), and the `nimbus decisions` read path is pure SQLite. Zero `egress_ledger` rows.

**Exit codes:** `1` = gateway not running; `2` = agent error (timeout or a malformed `agents.decisions` response).

---

## `nimbus pre-mortem`

The thirteenth built-in agent: a risk brief for a Jira epic, a Linear project, a monday.com parent item or an Azure DevOps epic, built from similar past ones of the same tracker already in the local index. Four sequential lanes — resolve the epic to its affected services, build an IDF-weighted service-overlap cohort of closed epics touching those services, compute five structural risks over that cohort (cycle-time overrun, size overrun, review drag, incident coupling, abandonment), and read recurring blocker themes mined by the background pass (schema **V53**). It then proposes — but never arms — one paused `incident_opened` watcher per affected service that resolves to a configured deployment-service id.

**Trackers are never blended.** A Jira epic is compared only with closed Jira epics, and a Linear project (indexed as `linear:project` items by the Linear sync, archived included, listed at most every 30 minutes) only with closed Linear projects; cohort rates never mix them. **Narrower within Jira:** `--service` overrides aside, affected-service derivation walks `parent_key`-linked children, which `jira-sync.ts` only populates for **team-managed** projects — a company-managed epic resolves to zero derived services. **For a Linear project** the children are the issues carrying its `project_id`, and an issue reaches a service only through a pull request whose title or opening text names the issue identifier (for example `ENG-123`) and that was indexed AFTER the issue (`nimbus index regraph` re-links earlier ones); issues older than the 30-day first-sync window are not indexed unless widened with `nimbus index rebody --service linear --since <days>`; cycle time runs from the project's creation, not its start date. Theme mining reaches a Linear project only if it was indexed after the last theme pass, so a brief may say "Up to N closed Linear project(s) may not have been mined for themes" (an upper bound: a project mined with no theme looks the same), and `--refresh` does not reach those. Any other tracker prefix (e.g. `asana:`) is reported as an unsupported-tracker gap, not silently ignored. **For an Azure DevOps epic** (a ticket of the type `Epic`; no other type is accepted) the children are the tickets directly below it and one level further down, and one reaches a service only through a pull request that says `AB#<number>` (title or first 512 characters). **For a monday.com parent item** (`monday:<item id>`) the children are its subitems, and one reaches a service only through a pull request that names its address (title or first 512 characters); only the latest five comments are indexed. A reference that is not indexed, or has no indexed subitem, is an error.

```text
Usage: nimbus pre-mortem <epic-ref> [--service <name>]... [--json] [--refresh] [--repropose]
  <epic-ref>   a Jira epic key, e.g. PROJ-120 or jira:PROJ-120, a Linear project,
               e.g. linear:<slug id | project URL | UUID | exact name>, a monday.com
               parent item, e.g. monday:<item id>, or an Azure DevOps epic,
               e.g. "AB#120" (with the quotes) or azure_devops:120
  --service    repeatable; overrides the derived affected-service set
  --refresh    run the pre-mortem theme pass before building the brief
  --repropose  re-create a previously-deleted watcher proposal for this epic
```

```bash
nimbus pre-mortem PROJ-120
nimbus pre-mortem PROJ-120 --service billing-api --service payments-api
nimbus pre-mortem PROJ-120 --refresh
nimbus pre-mortem PROJ-120 --repropose
nimbus pre-mortem PROJ-120 --json
```

**Options:**

| Flag | Description |
|---|---|
| `<epic-ref>` | Required. A Jira epic key (`PROJ-120`) or `jira:PROJ-120`; or a Linear project as `linear:<ref>` where `<ref>` is its slug id (the 12-character id at the end of the project URL, case-insensitive), the full project URL, the project UUID or its exact name (case-insensitive), tried in that order; a bare `https://linear.app/...` URL is accepted too. A reference that is not found, matches several projects (the error lists up to five and asks for the slug id) or finds no Linear projects indexed at all is an **error** (exit code 2), never an empty brief. A monday.com parent item is `monday:<item id>`; an Azure DevOps ticket is `"AB#120"` (`#` starts a comment in most shells, so keep the quotes) or `azure_devops:120`. Any other tracker prefix (e.g. `asana:`) is reported as an unsupported-tracker gap rather than looked up. |
| `--service <name>` | Repeatable. Overrides the derived affected-service set entirely — useful for a brand-new epic with no PR-derivable services yet. |
| `--refresh` | Run `premortem.refresh` (the on-demand theme-extraction pass) before building the brief. Unlike `glossary`/`decisions`/`ownership`'s `.refresh`, this is a bare awaited RPC call, not a `{ jobId }` long-running job — a disabled pass (`[premortem].enabled = false`) or a concurrent pass surfaces as a normal error, exit code 2. |
| `--repropose` | Deletes this epic's `premortem_watcher_proposal` tombstones before proposing, so a watcher the user had previously deleted is re-created (paused) instead of staying suppressed. Scoped to this one epic only. |
| `--json` | Machine-readable JSON output (otherwise Markdown). |

Like `nimbus owners`/`nimbus glossary`, `nimbus pre-mortem` **hard-rejects** an unrecognised flag rather than ignoring it.

**Watcher proposals — what they are and are not:** every affected service **that resolves to a configured deployment-service id** gets one `watcher` row inserted with `enabled = 0` (paused) plus a `premortem_watcher_proposal` tombstone, wrapped in one transaction so the two can never land separately. A paused row cannot fire — `automation/watcher-store.ts`'s `listEnabledWatchers` filters strictly on `enabled = 1` — until a human arms it through the existing watcher-arming path; `nimbus pre-mortem` never arms anything itself. Proposals depend on the target epic's affected services only, not on its cohort, so an epic with no comparable history still gets them. This is the one narrowly-bounded exception to the built-in-agent read-only shape invariant — see the `nimbus-agent-patterns` skill for its exact bounds and why it is not an I2/HITL matter.

**A proposal is scoped by affected service, not by connector.** The watcher condition carries `filter.affectedService` — the `[metrics.dora.<id>]` / `[ci.service.<id>]` id the repo resolves to — which the watcher engine matches against the incident's `graph_entity.metadata.affectedService`. The older `filter.service` axis matches the `item.service` **column**, which for an incident is always the connector id (`pagerduty`), so it can only ever scope a watcher to a whole connector. **A repo with no configured service mapping gets no watcher at all**, and the brief says so by name: falling back to the repo path would write a watcher that silently matches nothing once armed. Add a `[ci.service.<id>]` block whose `repos` names the repository, then re-run.

**A paused deploy-failure watcher is proposed beside each incident watcher.** For every affected service that maps to a configured `[ci.service.<id>]` id, `nimbus pre-mortem` also writes one paused `deploy_failed` watcher scoped by the same `filter.affectedService` (its own id and tombstone, so deleting one never suppresses the other; `--repropose` restores both). It fires on a deployment a CI job annotated through `POST /v1/deployments` with a `failure` conclusion: since Phase 10 IC2 the route graphs the stored row right after the annotation, so the `deployment` entity exists without `nimbus index regraph`. It matches nothing for a deploy a connector merely indexed (Vercel, Prefect record no `metadata.conclusion`), and `deployment.annotate` over local IPC maps no service, so it matches no service-scoped watcher. Deploy failure is a watcher condition kind, not one of the five risks, so no deploy-failure risk is computed and the brief says so in `## Gaps`. Arming either watcher is still your action (`nimbus watch resume <id>`).

**Review drag is measured only for pull requests carrying both an *opened* and a *merged* timestamp:** GitHub and GitLab can record both; Bitbucket never records a merge time, and a repo with no indexed pull request has neither. Where it cannot be measured the review-drag risk reports a gap that names the forge behind it, rather than a fabricated `0`. When review drag IS measured but some pull requests lacked a timestamp — linked to the cohort, or merged in the same repos over the repo-wide baseline window — those are left out of both medians and the summary names the forges concerned and why.

**Read-only in the request sense, not the write sense:** a plain `nimbus pre-mortem` never triggers HITL and never calls `connectors.dispatch` — the watcher-proposal writes above are plain local SQLite inserts, not egress. `agents.premortem` is deliberately excluded from the HTTP agent-invocation surface (`POST /v1/agents/{agent}`) and the MCP tool surface, matching `agents.preflight`, because those writes have no HITL gate and an external caller must not be able to trigger them unprompted; it remains reachable from the CLI (this command); it was removed from the Tauri allowlist in the role-packs desktop change, since the renderer never called it.

**Exit codes:** `1` = gateway not running; `2` = agent error (unknown or non-Epic epic key, unsupported tracker, or a `--refresh` pass failure).

---

## `nimbus negotiate`

The fourteenth built-in agent: a cited contribution brief for one person over a time window, assembled entirely from evidence already in the local index — no connector is opened and nothing is fetched live. Seven lanes: PRs authored (with size stats where the enrichment pass has reached them), PRs reviewed (approve / changes-requested / other), tickets opened and tickets closed by an authored PR, code and services owned, decisions authored, documents/notes/messages written, and incident/error-issue attribution — PagerDuty incidents resolved or assigned, and Sentry error issues assigned, reported as two separate counts (an error group that never paged anyone is not an incident). Either connector's absence, or its presence with no attributable edges yet, is reported as a named gap note rather than a false zero.

```text
Usage: nimbus negotiate [--since <duration>] [--person <id>] [--json]
  --since    window to summarise, e.g. 90d (default 90d, max 365d)
  --person   brief a different person by id (defaults to you)
```

```bash
nimbus negotiate
nimbus negotiate --since 180d
nimbus negotiate --person person:jane
nimbus negotiate --json
```

**Options:**

| Flag | Description |
|---|---|
| `--since <duration>` | Window to summarise (`ms\|s\|m\|h\|d\|w`, e.g. `90d`). Defaults to `90d`. The gateway rejects anything above `365d` outright (exit code 2, naming the 365-day bound) rather than silently clamping it — sized for a full annual review cycle, wider than every sibling agent's shared 90-day cap. |
| `--person <id>` | Brief a different, already-indexed person instead of yourself. Takes a **`person.id`** (`person:…`) — run `nimbus people search <name>` to find one. A `git:<email>` blame alias is **not** a person id: it is the identity the ownership pass emits for a git email with no `person` row, so **ownership is the only one of the seven lanes that can measure it** — the three lanes keyed on `item.author_id` (always a `person.id`) can never match it, and the `authored`/`opened` graph edges are built from `item.author_id` too, so PRs authored and tickets cannot either. An id that resolves to no person is not silently briefed as zero — the brief carries a gap note saying the counts are structurally zero rather than measured. Resolved **entirely from locally indexed data** — this opens no connector and fetches nothing live, the same as a self brief. |
| `--json` | Machine-readable JSON output (otherwise Markdown). |

Like `nimbus owners`/`nimbus pre-mortem`, `nimbus negotiate` **hard-rejects** an unrecognised flag rather than ignoring it — a typo'd `--persn` would otherwise silently fall through to the local user's own brief in response to a question about someone else, a wrong answer that looks like a right one.

**Every item-backed lane cites its evidence.** Under each count, the brief lists up to **5** of the actual items behind it — newest first, linked where the connector recorded a URL and plain text where it did not (never an empty or invented link). When a lane counted more than it lists, it says so: `…and N more not listed`. Two lanes differ on purpose: **ownership** carries no citations because it already names the services and directories it counted, and **tickets** cites only the issues you opened — the "closed by an authored PR" figure would otherwise cite issues someone else filed. The citation list obeys the same `personal_sources` gate as the counts, so a personal note never appears as a citation under a brief that says personal docs are off.

**Personal sources are off unless configured.** Confluence pages and chat messages are always in scope. Obsidian notes, Notion pages and Google Docs are mined only when their service is named in `[negotiate] personal_sources` in `nimbus.toml` — configuration IS the consent, following the `[glossary.terms]` precedent. The brief's `sources` block reports whether the opt-in is active and names the config key it reads. Entries are case-folded (`"Obsidian"` works), and an entry that names no recognised personal-document service is reported back in the brief as ignored rather than dropped in silence — "configured" means an entry actually widened the query, never merely that the key is present.

**The ownership section is authorship-derived, exactly as `nimbus owners` says.** The lane reads the same precomputed `owns` edges, derived from recency-weighted `git blame`. Every brief states plainly that this is who wrote the lines, not who is formally accountable: CODEOWNERS and on-call rotations are not factored into it, and reviewer data (the `reviewed` edges the "PRs reviewed" section above is built from) is **not** factored into the ownership ranking.

**Seven limits every brief states plainly — not decoration, the point of the command:**

- **The window is "active in", not "created in".** `item` carries no creation timestamp, only `modified_at` — which for GitHub is `updated_at`, the last touch. Every item-backed lane therefore filters on last-modified, so `--since 90d` means "authored by the subject at any time and touched within the last 90 days", not "authored within the last 90 days"; a ticket closed two years ago still counts if a bot commented on its PR last week. That would overstate the headline numbers silently, so the window line in every brief says so outright. (Two lanes sit outside the window: decisions windows on `decision_record.decided_at`, a real decision date, and ownership is not windowed at all — it is an all-time snapshot.)
- **Ownership can understate.** The ownership lane counts only `git_blame_line` rows whose git email maps to a known `person` row. Work committed under an unmapped alias — a second machine, an old address, a GitHub `noreply` address — is attributed to a separate, unmapped identity in the index and is **not** counted toward the subject. For a self brief the agent can usually detect this (it knows which git email self-resolution attempted) and adds a gap note naming it; for an explicit `--person` subject it cannot, since someone else's alias set is unknowable from here, and heuristically guessing by name/email was deliberately rejected as worse than an acknowledged gap.
- **Ownership can also be stale, or never computed.** The ownership lane is a read over the precomputed `owns` graph, not a live derivation, so every brief also states when that background pass last ran — or, if it has never run, says so and names `nimbus owners --refresh` as the fix — rather than presenting a possibly-outdated or empty list as current.
- **PR size stats carry their own coverage.** `additions`/`deletions`/`changed_files` live in a PR's metadata only where the enrichment pass has already run. `authoredPrs.stats` is an aggregate over whatever subset was enriched, and `authoredPrs.statsCoverage` (`covered` of `total`) is reported alongside it so the aggregate is never read as if it covered every authored PR.
- **Unattributable decisions are a fact about the index, not about the subject.** `decisions.unattributable` counts decisions mined from a source (Obsidian, Teams) that records no author at all — it is an index-wide count, never the subject's own. Reading "N authored, M unattributable" as "N + M decisions are mine, M just aren't linked to me" turns an undercount into an overstatement, so the brief spells out that those M decisions are not counted above and are not necessarily the subject's.
- **Agent-caused work is not credited to you.** An issue, message or page an MCP agent proposed and you approved (`nimbus captures accept`) ran on your credentials, so a sync indexes it as yours. In your own brief, `## Tickets` and `## Writing` leave out every indexed item an executed create action's result URL resolves to (`github`/`jira`/`linear` issue create, `slack`/`teams` message post, `confluence`/`notion` page create), and say how many. The match is best-effort: an action that returned no URL (Teams), a URL the sync does not store, or an artifact not yet synced cannot be matched, and an EDIT (`*.update`, `notion.block.append`) is never excluded, since the edited item may be your own work; those in-window actions are counted on a second line that says they may still be counted above. A brief about someone else (`--person`) is unaffected, because those actions ran as you.
- **On-call shifts and deploys triggered are not available at all.** The local index carries no attribution for either. The brief names both, unconditionally, on every run — never only when they would otherwise read as an empty or zero section, so a genuine zero is never confused with "cannot be computed." Incidents resolved is **not** on this list: the `person --resolves--> incident` graph edge is emitted and the incidents lane measures it directly, the same way Sentry error-issue assignments are measured via the `person --assigned--> error_issue` edge. Either measurement's absence — no PagerDuty/Sentry connector, or a connector with no attributable edges yet — is reported as its own named gap note instead of a silent zero.

The brief is also recomputed fresh on every invocation rather than cached, so two runs a window apart can legitimately disagree as the underlying index changes.

**Not reachable over the local HTTP API, nor as an MCP tool.** `agents.negotiate` is served on the CLI/Tauri socket only — it is excluded from the HTTP agent surface (`POST /v1/agents/{agent}`) and it defines no MCP tool, so a model driving `nimbus mcp-server` cannot invoke it either. Unlike `agents.preflight`/`agents.premortem` (excluded for their side effects) it writes nothing, but combined with `--person` an exposed version would let any holder of the `agents` bearer token — or any model driving the tool server — assemble a contribution dossier on any indexed person without the local owner initiating it. The CLI and Tauri renderer are same-machine, owner-initiated surfaces; the local HTTP API and the MCP tool server are not.

**Configuration — `[negotiate]` in `nimbus.toml`:**

| Key | Default | Meaning |
|---|---|---|
| `personal_sources` | `[]` | Personal-document services to mine in the docs/notes lanes — currently `obsidian`, `notion` and `google_drive` (Google Docs, counted for their owner in Drive). Empty means work artifacts only (Confluence, chat messages, and any other always-in-scope service). |

**Output (Markdown):** the resolved subject, the query window, each lane's counts (or a gap note where a lane could not be computed), the unconditional unavailable-evidence list, and the personal-sources status.

**Read-only:** never triggers HITL, never makes a live connector API call, never calls `connectors.dispatch` — every lane reads only the already-indexed graph and item tables. Zero `egress_ledger` rows.

**Exit codes:** `1` = gateway not running, or an unrecognised flag / unexpected argument (rejected by `parseNegotiateArgs` before the gateway is ever called); `2` = agent error (an out-of-range `--since`, or a malformed `agents.negotiate` response).

## Where decisions and terms are read from

**Configuration — `[sources]`, which items `nimbus decisions` and `nimbus glossary` are mined from:**

Every source is a `service:type` classified as one kind: `message`, `doc`, `ticket`, `commit` or `note`. The built-in table covers the shipped connectors; `[sources]` lets a role pack or you add types of your own. `[sources]` follows the same profile layering as [`[agents]`](./briefs.md#briefs-about-code-and-teams). **It affects `nimbus decisions` and `nimbus glossary`.**

| Key | Default | Meaning |
|---|---|---|
| `map` | none | A list of `service:type=kind` entries, for example `map = ["acme:ticket=ticket", "acme:wiki=doc"]`. `service` and `type` are `[a-z0-9_]+`; `kind` is one of the five above; 1 to 64 entries, with the same strict list syntax as the `[agents]` lists: the whole list on one line, strings in double quotes (a multi-line array or single-quoted string is refused, and a malformed value is ignored whole, with a `config explain` note). An unknown key in `[sources]` is ignored with a note. A pack may set it and you may set it. |
| `exclude` | none | A list of `service:type` entries to stop mining, built-in types included (for example `exclude = ["slack:message"]`). **Yours only: a pack cannot set it.** |

Rules: a **pack** entry is add-only. A pack may not name a built-in type, one of the seven personal email and calendar types (`gmail:email`, `outlook:email`, `imap:email`, `fastmail:email`, `protonmail:email`, `apple:email`, `apple:event`), or repeat an entry, and two packs mapping one type to different kinds conflict (the second install is refused before its prompt). **You** may add or re-kind any type, personal ones included. Precedence is pack, then `nimbus.toml`, then `nimbus.<profile>.toml`, the later layer winning per type; within one layer `exclude` beats `map`. `nimbus:*` types (the gateway's own items) are refused in every layer. The mapping is resolved live on each pass and each read, so an edit applies to the next pass or `nimbus decisions` without a restart.

Changing the mapping never deletes a decision or a glossary term. A newly mapped type is mined on the next pass over items already indexed (a re-included type only over the window it was unmapped); decisions from a type that is no longer mapped are hidden from `nimbus decisions`, its counts and candidate totals, and come back when the type is mapped again. Decisions whose source item is gone, and decisions an agent proposed that you accepted, always show. Glossary terms behave the same way: a term mined only from types that are no longer mapped is hidden from `nimbus glossary` (list, `<term>` lookups, suggestions, counts and the tour) and comes back with the type; manual and agent-accepted terms always show, displayed counts and top sources cover the mapped types only, and a gap note says how many terms are hidden. A term built from a source that is not remote-eligible has its search copy embedded on this machine only, even when a remote embedder is configured. Installing a pack does not run a pass: the next post-sync pass, or `nimbus decisions --refresh` / `nimbus glossary --refresh`, mines the new sources. `nimbus config explain sources` lists the effective entries with their origin, your exclusions and notes (for example a pack entry you overrode or excluded). A pack's install prompt lists its entries under `Sources added:`.
