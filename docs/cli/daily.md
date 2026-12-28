# Your day

What happened while you were away, what you did, and what waits for you. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

These briefs follow the settings that every brief shares: a local model may rewrite them into prose (`[agents] synthesis`, see [Briefs about code and teams](./briefs.md#briefs-about-code-and-teams)), and `[persona]` sets their [tone](./configuration.md#tone-and-personal-preferences).

## `nimbus catchup`

Personalized retrospective digest of everything that happened across connected services while you were away, weighted by your historical involvement. Unlike a uniform, service-scoped digest, `catchup` prioritizes activity by the user's recent work: services they own, repos they contribute to, incidents they've responded to, people they collaborate with frequently. Five parallel sub-agents (`s_owned_services`, `s_active_repos`, `s_responded_incidents`, `s_collaborators`, `s_window_items`); four-tier self-person resolver (override → git email → connected GitHub account → OS username). The window holds what happened, not what a repository contains: the local code index's `code_symbol` and `dependency` items are left out (they carry the time of the file or of the last sync, so they would always look recent); its commits are listed.

```bash
nimbus catchup
nimbus catchup --since 7d
nimbus catchup --since 24h --service github --json
```

**Options:**

| Flag | Description |
|---|---|
| `--since <duration>` | Window to summarise (default: `3d`); accepts `<n>d` / `<n>h` |
| `--service <id>` | Restrict the digest to one connected source, such as `github` (not a `[ci.service.<id>]` name; a source with no indexed items is named as a gap) |
| `--json` | Machine-readable JSON output (otherwise Markdown) |

**Output (Markdown):** sections per service, prioritized by a per-section relevance score; each section lists recent items (PRs, incidents, threads, tickets) with one-line context.

**Read-only:** never triggers HITL, never makes a live API call.

---

## `nimbus standup`

The sixteenth built-in agent: your own activity over a window, assembled entirely from the local index and formatted as copy-pasteable Markdown. Six lanes — pull requests active and merged, reviews given, tickets opened, incidents responded to, and Slack activity — each windowed on its own timestamp and each labelled with where that timestamp came from. Scoped to **you**: the person the people graph resolves for this machine, `[user] me_person_id` in `nimbus.toml` if set, else `git config user.email` matched against indexed canonical emails, else the account the GitHub connector is signed in with; it never guesses from your OS username, and refuses instead. There is no flag to run it for someone else.

```bash
nimbus standup
nimbus standup --since 3d
nimbus standup --all
nimbus standup --format slack
nimbus standup --json
```

**Options:**

| Flag | Description |
|---|---|
| `--since <duration>` | Lookback window (default: `24h`); accepts `<n>h` / `<n>d`, etc. Capped at **90 days** by `agents.standup` — a longer window parses locally and is then refused by the gateway. |
| `--all` | List up to 50 entries per section instead of the newest 10. |
| `--format <markdown\|slack\|plain>` | A text transform over the brief's own Markdown (default `markdown`) — never a re-render from the typed findings, so a synthesized rewrite's prose survives the transform. |
| `--json` | Print the typed findings instead of the brief. |

**Output (Markdown):** `# Standup`, a preamble stating the window, who the brief is about and how that identity was decided, then `## Pull requests active`, `## Pull requests merged`, `## Reviews given`, `## Tickets opened`, `## Incidents responded to` and `## Slack activity` — each rendered even when empty (`_None in this window._`), because a missing heading and an empty one say different things — followed by the reserved `## Gaps` section. Entry timestamps carry the **time**, not just the date: over a 24-hour window a date-only stamp would render every entry identically.

**An unresolvable identity REFUSES rather than printing an empty standup.** Every lane keys on the resolved person, so with no identity the brief would be six empty sections — indistinguishable from a quiet day, and a false claim about your work in output meant to be pasted into a channel. `nimbus standup` exits non-zero with `ERR_STANDUP_IDENTITY_UNRESOLVED` and names the fix (`nimbus people list` to find your id, then `[user] me_person_id`).

**Three things it cannot tell you, and says so unconditionally in `## Gaps`:**

- **Deployments you triggered.** No connector records who started one — a CI run is indexed without the person who started it (the `ci_run` items carry no author), a deployment a CI job reports with `POST /v1/deployments` names nobody either, and nothing in the index links a person to a deployment. `nimbus changelog` lists deployments without attributing them.
- **Tickets you moved or commented on.** Ticket comments are not indexed as items, and Jira/Linear are indexed with only a ticket's current status rather than its transitions. Only tickets you **opened** appear.
- **Work recorded under a further account.** Attribution runs through the person Nimbus resolved, plus the account GitHub is connected with when the index holds that one as another person (your tickets under your email address, your pull requests under your GitHub name). The brief then names both, and `nimbus people link <a> <b>` makes them one person for every command. With `[user] me_person_id` set, that person is used alone and the GitHub account is only named. Any other account of yours is absent.

**Where each lane's timestamp comes from** — the brief discloses this in its preamble, and the distinction is sharper here than on `nimbus changelog` because the default window is a single day:

| Lane | Timestamp | Can it sit in the wrong window? |
|---|---|---|
| Pull requests merged | `metadata.merged_at` | No — a real event field |
| Tickets opened | `metadata.created_at_ms` | No — a real event field, written by both ticket connectors |
| Reviews given | `item.modified_at`, which for a `review` row **is** its `submitted_at` (one immutable row per review) | No, except where the source payload carried no timestamp |
| Slack activity | `item.modified_at`, which for a `message` row **is** its Slack `ts` (one immutable row per message) | No, same exception |
| Pull requests active | `item.modified_at` — GitHub's `updated_at` | **Yes** |
| Incidents responded to | `item.modified_at`, the same basis `nimbus metrics dora` uses | **Yes** — under-reports by sync lag |

`## Pull requests active` is deliberately not called "opened": a `pr` row carries no creation timestamp at all, so "pull requests I opened in the last 24 hours" is not a question this index can answer. What it can answer is which of your pull requests moved, which for a standup is the more useful one. Merged pull requests are excluded from that section, since they are reported under their own heading.

**Slack activity is summarised by THREAD as well as by message** (`N messages across M threads`), because eleven replies in one thread is one conversation rather than eleven items of work. Only Slack messages are counted; Discord messages are not.

**Each section lists its newest 10 entries** and says how many more there are (`_and 25 more_`); `--all` lists up to 50, and so does `--json`. When the default of 10 left something out, a line on stderr names `--all`, so it is not pasted with the text; `--all` and `--json` print no such line. Other callers of `agents.standup` set the number with `perSection` (1 to 50, default 50).

**`## Reviews given` lists pull requests**, each once, with the number of your reviews and the time of the newest. GitHub stores every reply in a review as a review of its own, so one pull request can have many. The single reviews are in `reviews` of `--json`. `counts` (visible via `--json`) always carries the true pre-cap total per lane, so the truncation is recoverable.

**Read-only:** never triggers HITL, never makes a live connector API call. Not reachable over the local HTTP API, nor as an MCP tool, nor from ChatOps — `agents.standup` is served on the local IPC socket and is on the Tauri `ALLOWED_METHODS` allowlist (I7, since the role-packs desktop change), where the caller is the local owner. Unlike `nimbus changelog`'s exclusion, the external exclusion is not a sequencing decision: this brief is owner-scoped by construction, so an external caller cannot ask about *itself* and would instead receive the gateway owner's day. An external surface for it needs a way to establish who is asking first. It **is** eligible for `nimbus fleet`, which is a different principal — owner-configured in advance, running in-process, and about its own owner.

---

## `nimbus briefing`

Your morning briefing, built from the local index. It makes **no provider call** and **uses no model**: the text is rendered deterministically, and nothing leaves the machine except a local notification.

```bash
nimbus briefing              # the newest successful briefing
nimbus briefing now          # compose one now
nimbus briefing list --limit 10
nimbus briefing status
nimbus briefing --json
```

| Subcommand | Description |
|---|---|
| *(none)* | Print the newest successful briefing with a `fired <time> - schedule\|manual` footer. Exit 1 with a hint when there is none yet. |
| `now` | Compose a briefing now (a manual run; it also shows the notification, except on a demo gateway). `ERR_BRIEFING_BUSY` while another is being composed. |
| `list [--limit <n>]` | One line per run, newest first (1 to 100, default 20): id, time, how it started, status, headline; a skipped run shows its reason. |
| `status` | Whether it is on, the schedule and zone, the next fire, the last run, the deadline scan, each section's connected sources, and whether the notification will show. |
| `--json` | The raw result on one line. |

Text from the index (a title, a sender) is stripped of control characters before it reaches the terminal. `briefing.ready` is a gateway event: `nimbus tail --filter briefing` follows it.

**Configuration** (`nimbus.toml`; a bad value falls back to that key's own default and `nimbus config explain` names it, nothing is clamped):

| Key | Default | Range |
|---|---|---|
| `[briefing] enabled` | `false` | |
| `[briefing] schedule` | `"30 8 * * 1-5"` | a five-field cron expression that cannot fire more often than hourly |
| `[briefing] tz` | the machine's zone | an IANA zone |
| `[briefing] sections` | all nine | a one-line array of `calendar`, `oncall`, `incidents`, `reviews`, `tickets`, `mail`, `chat`, `flags`, `deps`; the order is the order shown. `flags` (stale feature flags, Phase 8 S2a) is automatic: with no LaunchDarkly, Flagsmith, Split or Unleash connector it is left out of the brief, its gaps and `nimbus doctor`. `deps` (risky dependency-bot PRs, Phase 12 slice 8; see deps-watch under `nimbus deps`) is automatic too, on the GitHub connector |
| `[briefing] retention_days` | `30` | 1 to 365 |
| `[briefing] snapshot_interval_minutes` | `15` | 5 to 240 |
| `[briefing.deadlines] enabled` | `false` | independent of `[briefing] enabled` |
| `[briefing.deadlines] lead_hours` | `24` | 1 to 168 |
| `[briefing.deadlines] quiet_hours` | `24` | 1 to 336 |
| `[index] dbt_test_retention_days` | `30` | 7 to 365, an integer; how long dbt Cloud test results (`dbt` `data_quality_test` items, by the run's finish time) are kept, pruned daily in batches of 500 through the index's normal delete path (other sources' data-quality items are never touched); a value outside the range falls back to 30 and `nimbus config explain index.dbt_test_retention_days` says so |
| `[orchestration] run_retention_days` | `30` | 7 to 365, an integer; Airflow, Dagster and Prefect run rows (`airflow:dag_run`, `dagster:job_run`, `prefect:flow_run`) whose run ended (else started) longer ago are deleted by a daily pass; the DAG, job and deployment rows are never pruned by it |
| `[index] schema_history_retention_days` | `365` | 7 to 3650, an integer; how long warehouse column-set observations (the schema history behind the Data Incident Brief) are kept, pruned daily. The newest observation of each table is always kept; a value outside the range falls back to 365 with a warning |
| `[index] history_retention_days` | `180` | 7 to 3650, an integer; how long item-history rows (the change log behind `--at`) are kept, pruned daily in batches. There is no `0` (an unbounded history table is not a mode); a value outside the range falls back to 180 and `nimbus config explain index.history_retention_days` says so |

**The notification shows counts only** (`3 meetings · 2 reviews waiting · on call today`; `2 open items due within 24 h with no recent activity`): never a title, sender, repository, channel or time. A missed slot is caught up if the gateway starts within three hours of it, otherwise it is recorded as skipped; enabling the briefing fires nothing until the next slot; a wall time inside a spring-forward gap has no slot that day.

**Bounds.** Outlook mail is counted per message (no thread key or sender is indexed); an empty work snapshot reads "not run yet", never "nothing assigned"; GitHub only for reviews; Slack unread needs the read markers the Slack sync records.

## `nimbus tail`

Follow the gateway's operational event stream live: connector health transitions, watcher fires, sync completions, extension mutations, HITL prompts/resolutions and pushed on-call briefs, composed briefings, incident records and egress-ledger commits — the categories a running gateway can tell a connected client about outside a direct IPC call.

```bash
nimbus tail
nimbus tail --filter sync
nimbus tail --filter connector,hitl --json
```

On start it writes `Following gateway events (Ctrl-C to stop)…` to **stderr** (stdout stays the event stream), so a quiet stream is not mistaken for a hang.

**Options:**

| Flag | Description |
|---|---|
| `--filter <categories>` | Comma-separated, repeatable: `connector`, `watcher`, `sync`, `extension`, `hitl`, `oncall` (a pushed on-call brief, [`nimbus oncall pushed`](./on-call.md#nimbus-oncall-pushed)). `briefing` (a composed morning briefing), `incident` (an incident record was created or got a new version: `incident <recordId> v<version> <status>`, [`nimbus incident`](./on-call.md#nimbus-incident)), `egress` (ledger rows committed: `head <headId> (<rowCount> rows)`; local connections only, up to 250 ms late). Default (flag omitted): all of them. An event of a kind this build does not recognise is never filtered out, even under a narrow `--filter` — a stream that silently drops what it does not recognise is worse than one unfamiliar line. |
| `--json` | Emit the raw JSON-RPC notification (`{method, params}`) as one JSON object per line, instead of the human-readable rendering. |

**`nimbus tail` is follow-only** — the same contract as `tail -f -n 0`. It shows only what happens *from the moment it connects*; there is no backfill of events that occurred before it started, and nothing it prints is persisted anywhere. Reaching for it after the fact (e.g. "what happened to that sync ten minutes ago?") will not work — that history exists only if some other subsystem records it (the egress ledger, `nimbus audit`), not here.

**Deliberately excluded: per-item sync progress.** Every event on this stream is a `broadcastNotification` fan-out to *every* connected client, so a connector mid-sync emitting one event per item would flood every open `nimbus tail`, every desktop window and every other IPC client at once. The categories above are the coarse-grained, operationally relevant subset; item-level detail stays out of the broadcast surface entirely.

**Extension events can carry an empty `extensionId`.** On an `extension.stateChanged` event whose `action` is `"update"`, an `extensionId` of `""` does not name an extension — it means the originating `extension.update` request named no target at all. The gateway emits the event anyway rather than throwing on malformed input, so a blank id on an `update` action is a request-shape signal, not an id to look up.

**Exit codes:** `0` on a clean Ctrl+C (SIGINT/SIGTERM); `1` if the gateway is not running when the command starts, or if the gateway connection is lost while streaming.

**Read-only, local-socket only:** connects over the same IPC socket as every other CLI command; not reachable over the local HTTP API, MCP, ChatOps, or the Tauri renderer allowlist.
