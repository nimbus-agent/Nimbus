# On call and incidents

The state of your shift, an incident's timeline and suspects, a draft for the status page, and infrastructure that drifted. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

These briefs follow the settings that every brief shares: a local model may rewrite them into prose (`[agents] synthesis`, see [Briefs about code and teams](./briefs.md#briefs-about-code-and-teams)), and `[persona]` sets their [tone](./configuration.md#tone-and-personal-preferences).

## `nimbus oncall`

The seventeenth built-in agent: **one incident, and everything the local index can honestly say about the change around it.** With no flags it briefs the newest active incident assigned to you; `--incident <item-id>` names one outright and `--service <name>` picks the newest active one on a configured service.

```bash
nimbus oncall
nimbus oncall --service checkout
nimbus oncall --incident "pagerduty:PXXXXX"
nimbus oncall --since 3d --format slack
nimbus oncall now --service payment-service
```

**Options:**

| Flag | Description |
|---|---|
| `--incident <item-id>` | Brief this incident by its **index item id** (not its PagerDuty number — find one with `nimbus query --type incident`). Accepts a resolved incident, which is the postmortem case. Mutually exclusive with `--service`. |
| `--service <name>` | Pick the newest active incident on this configured service. Mutually exclusive with `--incident`. |
| `--since <duration>` | **Chat lookback only** (default: `24h`, capped at 90 days — rejected locally, so a typo fails on the command line rather than after a round trip). The deployment, change and prior-incident lanes anchor on when the incident *opened* and are not affected by this flag. |
| `--format <markdown\|slack\|plain>` | A text transform over the brief's own Markdown (default `markdown`) — never a re-render from the typed findings, so a synthesized rewrite's prose survives. |
| `--json` | Print the typed findings instead of the brief. |

**Output (Markdown):** `# On-call`, a preamble naming the incident and the chat window, then `## Incident`, `## Last deployment before the alert`, `## Change in that deployment`, `## CI`, `## Chat` and `## Prior incidents on this service` — each rendered even when empty (`_None found._`), because a missing heading and an empty one say different things — followed by the reserved `## Gaps` section.

**Nothing with no incident is a REFUSAL, not an empty brief.** Every section anchors on a selected incident, so with none the brief would be six headings over nothing — which during an incident reads as *you are clear*, the one wrong answer that looks like a good one. `nimbus oncall` exits non-zero with `ERR_ONCALL_NO_ACTIVE_INCIDENT`, and names the two other shapes plus `nimbus index health`. Two sibling refusals exist and are deliberately distinct: `ERR_ONCALL_IDENTITY_UNRESOLVED` (Nimbus cannot tell who you are — a different fix entirely from "nobody is paging you", and collapsing the two would tell an on-call engineer they are clear when nothing was ever checked) and `ERR_ONCALL_INCIDENT_NOT_FOUND`.

**Runner-up incidents are labelled by how they were selected.** With no flags they are *other active incidents assigned to you*; with `--service` they are *other active incidents on this service* — that query filters on service and status alone and applies no assignee predicate, so calling them yours would be false.

**The prior-incident count is a floor once it saturates.** That lane over-fetches one past its display cap, so a service with forty earlier incidents reads *at least 11* rather than a precise-looking `11`. Recurrence is the signal the lane exists for, so understating it silently would defeat the point.

**The deployment is the one before the alert — that is timing, not cause.** Nothing in the index links a deployment to an incident. The heading says what the claim is and the preamble says what it is not; neither calls it a root cause.

**Incident status is only as fresh as the last PagerDuty sync, and the preamble always says how stale that is.** This is the one disclosure that qualifies the *selection* rather than a count: a resolved incident whose row has not been re-synced still reads `triggered`, so a stale sync can put you in front of an incident that closed an hour ago. It is printed even when the sync is seconds old — a line you only ever see when something is wrong gives you no way to calibrate what it means.

**Three things it cannot tell you, and says so unconditionally in `## Gaps`:**

- **How any earlier incident was resolved.** An incident is indexed with its status as its entire body, so no resolution note, remediation step or postmortem link exists anywhere in the index. Prior incidents can say *who* closed one and *when*, never what they did — which is why that lane is framed around recurrence, the signal it can actually carry.
- **What the change did.** No connector indexes a patch, a changed-file list or a commit message body, so a pull request is described by its title and its added/removed line counts and nothing more.
- **Anything paged through OpsGenie.** There is no OpsGenie connector, so this brief has nothing to select from there and its silence is not evidence that nobody is paged.

**A conditional gap names the missing merge commit:** a deployment is matched to its change by merge commit (a short commit id is enough when only one merge fits it), and only the GitHub connector records one, so on GitLab and Bitbucket the change section is always empty. The brief says so as a `missing_connector` gap, and states the limit plainly: there is no remedy on GitLab or Bitbucket today, and on GitHub the thing to check is that the pull request which merged the commit is indexed.

**The CI section needs the run id.** It shows the run that the deployment was reported with (`--run-id` on [`nimbus deploy annotate`](./ci-cd.md#nimbus-deploy-annotate), `run-id` in the GitHub action), for GitHub Actions, GitLab and CircleCI. When a deployment was found but not its run, `## Gaps` says which it is: the deployment was reported without a run id, runs of that CI service cannot be matched, or the run is not in the index or ran for another commit.

**Service bindings (Phase 10 IC2).** `[ci.service.<id>]` and `[metrics.dora.<id>]` also accept `jsm_alert_tags` (JSM Operations alert tags, matched case-insensitively), `alert_services` (what the alerts of a monitoring tool such as Prometheus, Grafana or Datadog call the service, besides its id, matched case-insensitively; an alert counts only for a service whose `deploy_environments` hold its environment), `cloudwatch_alarms` (names of CloudWatch alarms, `*` for any run of characters, upper and lower case count, e.g. `checkout-*`; only an alarm named here opens an incident record), `sentry_projects` (Sentry project slugs), `data_models` (warehouse model globs, `*` only, e.g. `analytics.payments.*`) and `depends_on` (service ids this one depends on; stored for the cascade, a missing target only warns). At most 50 entries each; an invalid entry is an error naming `[block.id].key`. `chat_aliases` (Phase 10 IC3; the chat terms the incident record searches for this service instead of the derived ones) is accepted too. `repos` is still required. `nimbus metrics dora` reports `incomplete_resolution_data` on MTTR when resolved PagerDuty incidents have no recorded resolution time (rows written before IC2 until they re-sync), and `nimbus changelog` lists a resolved incident at its recorded resolution time (`event`) or, for an older row, at its last-touch time (`index`).

**One more conditional gap is worth fixing when you see it:** an incident whose PagerDuty service maps to no configured Nimbus service leaves the deployment, change, CI and chat sections structurally empty. The brief names the unmapped PagerDuty id and points at the `[metrics.dora.<service>]` / `[ci.service.<service>]` binding — the same one `nimbus metrics dora` already uses.

**Read-only:** never triggers HITL, never makes a live connector API call. Reachable over the local HTTP API, as an MCP tool and from ChatOps — but **only on its explicit shapes**. The zero-parameter owner-scoped form is refused for an external caller, because it resolves the *gateway owner's* identity: a bearer token cannot ask about itself and would receive the owner's active incident, assignees included. That is the concern that keeps `agents.standup` off every external surface entirely; the difference here is that `oncall` has an answerable external shape, so the bound sits on the **shape** rather than the method — the same split invariant `I36` applies to `agents.ghost` / `agents.conflicts`. Eligible for `nimbus fleet`, where a job names its service and the prior-incident lane is the half a nightly digest watches move.

---

## `nimbus oncall now`

Who is on call right now, from the on-call shifts the index holds (PagerDuty and Jira Service Management Operations). It makes **no provider call**: the shifts are refreshed at most every 15 minutes by the existing `pagerduty` and `jira` syncs, so every answer carries the age of its data.

```bash
nimbus oncall now
nimbus oncall now --service payment-service
nimbus oncall now --service payment-service --json
```

| Flag | Description |
|---|---|
| `--service <id\|name>` | A Nimbus service id (resolved through its `[ci.service.<id>]` PagerDuty services), a PagerDuty service id or name, or a schedule or escalation-policy name. Tried in that order; the output says which matched. Omit it for every indexed shift. |
| `--json` | Print the result object (`status`, `asOfMs`, `query`, `resolvedVia`, `youAreOnCall`, `sources`, `shifts`, `next`, `known`, `gaps`) on one line, with the same exit codes. |

**Statuses and exit codes.** `ok` (exit 0): who is on call, with level, end time when known and a trailing `<- you` marker when it is you. `none_on_call` (exit 0): the data exists and matched but no shift covers now, with the next shifts; an answer. `no_match` (exit 1): nothing matches the term, and the known schedule, policy and service names are listed on stderr. `no_data` (exit 1): no on-call data is indexed, and the gap names what to connect. An empty list is never printed as "nobody".

**Data age.** One line per source (`PagerDuty data 3 min old`), and `WARNING: older than 1 h; the shift may have changed` when a source's oldest row is stale or has no recorded age.

**Bounds.** Reply shapes of the providers are not verified against live accounts. Jira Service Management shifts carry no start or end time and no service mapping (look them up by schedule name). PagerDuty `you` needs a user-level API token or `pagerduty.from_email` (`nimbus connector auth pagerduty --token <token> --username <email>`). `nimbus ask "who's on call for payment-service?"` uses the `oncall_now` tool only where the Mastra agent runs (with a remote model vendor); the local-router path has no tools, and there only ranked retrieval of the shift rows can surface the answer. The IPC method is `oncall.now` (LAN-forbidden, renderer-callable, served by a demo gateway); the `nimbus oncall` brief also carries an `On call now` line under `## Incident`.

## `nimbus oncall handoff`

A shift handoff brief for the next person on call, from the local index only. It makes **no provider call**, **uses no model** and asks for **no approval**; nothing is written.

```bash
nimbus oncall handoff
nimbus oncall handoff --since 8h
nimbus oncall handoff --since yesterday-18:00 --until 2026-11-16T06:00Z --service checkout
nimbus oncall handoff --json
```

| Flag | Description |
|---|---|
| `--since <duration\|time>` | Window start: a duration back from now (`12h`, `2d`) or a time in the forms `nimbus query --at` accepts (`2026-11-16T08:00Z`, `2026-11-16T08:00` in the gateway zone, `yesterday-18:00`, `-2h`). Default: when your current indexed on-call shift began (at most 7 days back) if a shift is marked as yours, else 12 hours back. The window may not exceed 31 days. |
| `--until <duration\|time>` | Window end, same forms; default now. With only `--until`, the window is the 12 hours before it. |
| `--service <id\|name>` | Limit incidents, alerts, deployments and the watch-list to one `[ci.service.<id>]` (its PagerDuty services, `jsm_alert_tags` and deployments). An unknown name exits 1 and lists the configured ones. |
| `--json` | Print the structured result on one line, with the same exit codes. |

**Sections.** *Shift*: the window and why it was chosen, your shift, who is on call now, who is next. *Events during the shift*: PagerDuty incidents and Jira Service Management alerts opened, changed (status, severity, urgency, assignee) or resolved, in time order, each marked `(observed)` when its time is the moment a sync saw the change rather than the provider's own; then the deployments that started in the window. *Still open*: incidents and alerts open at the end of the window, oldest first. *Watch-list*: items reopened after being resolved or whose status changed more than once, deployments followed by an incident or alert of the same service within that service's `incident_window_minutes`, and your assigned Jira, Linear, monday.com, Azure DevOps and GitHub work due within 24 hours of the window end (overdue included). *Incident records* (Phase 10 IC9a, only on the CLI and the desktop, which declare their kind; absent for any other client): the records the incident engine assembled (`nimbus incident list`) that were opened in the window, resolved in it, still open at its end, and **smouldering** (open more than 4 hours at the window end, or re-triggered: an `item_history` status change from `resolved` or `closed` back to an open state inside the window; listed once, a re-trigger wins over age). It covers all five incident sources, not only PagerDuty and Jira Service Management, and follows `--service` through the bound service. Open and resolved come from the stored record as of its last refresh. Then `## Gaps` and `## Data freshness` (Sentry, Monte Carlo and Bigeye freshness join the PagerDuty and Jira lines when the records section is present). Each list shows at most 50 entries; the rest are counted.

**Honesty rules.** A section with no substrate says so in `## Gaps`; an empty list is never the only evidence that nothing happened. Gaps name: no incident record assembled yet (the record lists are empty because nothing can be read), records that carry no open or close time, a window that ends in the past, that this brief does not read remediation proposals, runbook steps or radar findings, no incidents or alerts indexed, history that begins after the window starts, unsourced observation times, a shift that is not marked as yours, Jira Service Management shifts without times, no deployments or bindings, an empty work snapshot, and capped lists.

**Bounds.** The index holds current and upcoming shifts only, so a shift that already ended cannot be found: run this before it ends or pass `--since`. PagerDuty marks a shift as yours only with a user-level token or `pagerduty.from_email`. State-change history begins at the V94 upgrade. Only PagerDuty incidents and Jira Service Management alerts are read. A window that ends in the past places items by their own open and resolution times; an item that changed afterwards without a provider time may be misplaced. Reply shapes of the providers are not verified against live accounts. Not reachable over LAN, HTTP, MCP or ChatOps; the method is on the desktop allowlist.

## `nimbus oncall pushed`

Read the brief the gateway assembled **on its own** when a P1 page reached you — the on-call push. This is the read side of an unattended pass: with `[oncall.push] enabled = true` (default **off**), every PagerDuty sync checks for an ACTIVE (`triggered`/`acknowledged`) incident assigned to you, with a severity in `{"p1"} ∪ [pagerduty] severity_p1_aliases` (or the `[oncall.push] severities` list, which replaces that set), that opened at or after the moment push was enabled (minus five minutes). Each such incident gets **one** brief, assembled exactly as [`nimbus oncall --incident`](#nimbus-oncall) would assemble it, stored, announced by an `oncall.briefPushed` gateway event, and readable here. It also raises an OS notification ([`nimbus notifications`](./gateway.md#nimbus-notifications); real since 2026-10-10), recorded as `skipped` when OS notifications are off or unavailable on this gateway; `nimbus tail --filter oncall` (the event) and this command remain the durable delivery surfaces. When `chatops_namespace` names a namespace with policy `notify` channels and `[chatops]` is enabled, a three-line headline is also posted there (at most three per delivery, then one summary); `delivery.chatops` in `--json` shows the outcome.

```bash
nimbus oncall pushed
nimbus oncall pushed list
nimbus oncall pushed "pagerduty:PXXXXX"
nimbus oncall pushed "pagerduty:PXXXXX" --retry
nimbus oncall pushed "pagerduty:PXXXXX" --remediate
nimbus oncall pushed --json
```

| Form | What it does |
|---|---|
| `nimbus oncall pushed` | Print the newest pushed brief. With none, prints `No pushed briefs yet.` and exits `0` (an empty list is an answer); if push is off it says how to turn it on. |
| `nimbus oncall pushed list` | One line per stored brief, newest first: time, `ok`/`FAILED`, incident id, `[service]` when known, title. |
| `nimbus oncall pushed <incident-id>` | Print that incident's brief. Exits `1` when none is stored for the id. |
| `--retry` | Only with an incident id: re-assemble a brief for that incident (the recovery path when a stored brief is `FAILED`). |
| `--json` | Print the stored record as JSON. Exit codes are unchanged: a failed brief or a named id with no brief exits `1`. |
| `--remediate` | Only with an incident id, at a terminal, with no other flag (Phase 10 IC5b): run the remediation proposal that push carried. It calls the same gateway path as [`nimbus incident remediate <id> --pick`](#nimbus-incident): the proposal is re-derived from the record as it is now and claimed, and the executor's own prompt (the typed preview, the target's current state, `Proposed by: the incident engine`, the reversibility label, and for a Wave 4 write the typed confirmation) appears in this terminal; only a person can approve (`--yes` is a usage error). Exits `2` without a terminal and `1` when the push carried no proposal, the run was declined or failed, or the proposal is stale or past its proposal's expiry (2 hours from when it was first derived, or from the owner's latest `nimbus incident remediate <id>` listing that revived it, so an id the owner has since re-listed can still run) (it then prints `nimbus incident remediate <record-id>` to list the current ones). On success it prints the action id and, for a reversible action, the `nimbus incident undo` line. |

A brief that could not be assembled is stored as `FAILED` with its failure code and is never silently dropped; the command prints the code and the exact `--retry` line, and exits `1`. A retry of a record from a source other than PagerDuty is re-assembled and stored, but delivered to the sinks only if it passes the push proof again now (the source is still in `[oncall.push] sources`, the record is open, bound and in the push severity set, and you are on call for its service on fresh data); otherwise the command prints `Retried and stored; not delivered: <reason>.` (and `notDelivered` under `--json`). A PagerDuty retry is delivered as before.

**Configuration** (`nimbus.toml`):

```toml
[oncall.push]
enabled = false          # default off; a role pack (the bundled DevOps pack, 1.1.0) may set it, and it is read live; your own file still wins
severities = []          # [] = {"p1"} plus [pagerduty] severity_p1_aliases; a non-empty list REPLACES that set
chatops_namespace = ""   # "" = post nothing; else the namespace whose policy notify channels get each pushed headline
retention_days = 90      # stored briefs older than this are pruned at boot (even when disabled) and on each run
sources = ["pagerduty"]  # whose incident records may be pushed; [] pushes nothing. Another source (jira, sentry, montecarlo, bigeye, prometheus, grafana, datadog, cloudwatch) is pushed only for a record bound to a service, when the index shows YOU on call for it
                         # guardduty is no value: the record of a security threat stays on your command line and desktop app
```

**What is pushed (Phase 10 IC3).** The push pushes the incident record the gateway assembled ([`nimbus incident`](#nimbus-incident)), assembling a candidate's on demand, so the stored brief is the record's Markdown. A PagerDuty incident is selected exactly as before (assigned to you, active, severity in the set above). With `sources` widened, a record of another source is pushed ONLY when all of these hold, each failure counted under its own reason and shown by `nimbus oncall pushed list` ("The last run did not push: ..."), and never broadcast: its severity is in `[oncall.push] severities` (default `p1`, so out of the box only a JSM `p1`; list `fatal`, `sev1` and so on to include Sentry and Monte Carlo; `[incident] severities` never filters a push), it is open with an open time after push was enabled, it is bound to a `[ci.service.<id>]` service, the index shows YOU on call for that service now (a current PagerDuty shift of yours for one of the service's `pagerduty_services`, fetched within 60 minutes; `isMe` needs a user-level token or `pagerduty.from_email`; a JSM schedule cannot prove it), and the source is listed in `sources`. A record that fails a check is simply not pushed this run and is re-evaluated at the next. With `[incident] enabled = false` a page is still never dropped (the push assembles its own PagerDuty candidates), but other sources have no candidates until records exist, and `nimbus oncall pushed list` says so.

**Pack-settable and live.** `enabled` is the one `[oncall.push]` key a role pack may set (the bundled DevOps pack, version 1.1.0, sets `enabled = true`). It takes effect without a gateway restart: installing or removing a pack, or editing your own `nimbus.toml`, is picked up without a restart, and a disable followed by an enable does not backfill the gap: incidents opened while it was off are pushed only if they opened no further back than 5 minutes before the re-enable. Your own `nimbus.toml` or profile file still overrides a pack, so an explicit `enabled = false` keeps push off. Every other `[oncall.push]` key (`severities`, `chatops_namespace`, `retention_days`) is read at gateway start and is not pack-settable. A DevOps pack installed before 1.1.0 shows `update available` in `nimbus pack list`; re-install it to pick the key up.

**What a push never does.** It never runs synthesis — the stored brief is the deterministic render, so nothing is sent to a model. The `oncall.briefPushed` event carries only `{incidentId, status}` (an `ok`/`failed` status), never the brief. The OS notification ([`nimbus notifications`](./gateway.md#nimbus-notifications)) carries the incident title and id, never the brief, and is capped at three per run plus one summary. Each row records its toast outcome: `delivered`; `coalesced` into the summary; `skipped` when OS notifications are off or unavailable on this gateway (the reason points at `nimbus notifications status`); or `failed` with the reason when the notification service refused it, e.g. its rate limit. An incident with no recorded opening time is never pushed, enabling push never backfills history, and the gateway reconciles the enable moment at boot rather than trusting a timestamp from an earlier run.

**Bounds.** A GDPR purge does not sweep stored pushed briefs — retention is the bound, as for `fleet_brief`. The desktop app's On-call page reads the same briefs (it cannot retry; a failed row shows the `--retry` command above), but the desktop app **has not been released yet**, so today the CLI is the only way to read them. **Approving from the push (IC5b).** A pushed brief whose record has an open remediation proposal ends with `## Proposed remediation` (the reversibility label first, the kind, the tool, the reasons, the expiry and the exact `--remediate` command); of several open ones it takes a rollback of an application Nimbus rolled back here before, then any other rollback, then a repeat, then an acknowledgement. Before it stands `## Deployments that may matter`, as it was when the brief was pushed ([below](#deployments-that-may-matter)), and `--json` carries it as `proposal`; the push itself approves nothing. **Not shipped:** a Remediate action in the ChatOps headline (it needs an owner ruling on I20 and I57 (b)), and the desktop showing the proposal. `nimbus tail --filter oncall` follows the event live; `nimbus doctor` warns when push is enabled but your identity is unresolved, since nothing could then ever be selected; when `chatops_namespace` is set but ChatOps is not running; and when the newest pushed brief skipped ChatOps because that namespace has no `notify` channels in the org policy.

**Reach.** The three methods behind it (`oncall.pushedList`, `oncall.pushedGet`, `oncall.pushedRetry`) are not reachable over LAN, HTTP, MCP or ChatOps. Only the two reads are on the Tauri allowlist; `oncall.pushedRetry` is CLI-only.

---

## `nimbus incident`

The incident records the gateway assembled from the local index when a PagerDuty incident, a Jira Service Management Operations alert, a Sentry issue, a Monte Carlo or Bigeye item, a severe alert of Prometheus, Grafana or Datadog or a linked alarm of CloudWatch was indexed. It makes **no provider call** and **uses no model**: a record is built from the index alone and rendered deterministically; nothing leaves the machine.

```bash
nimbus incident list                      # newest first
nimbus incident list --open --service payment-service --limit 20
nimbus incident list --source jira --json
nimbus incident list --source guardduty   # the security threats
nimbus incident show inc_0123456789abcdef # a record id
nimbus incident show pagerduty:PXXXXX     # a trigger item id
nimbus incident show PXXXXX --json        # the provider's own id
nimbus incident show prometheus:XXXXXX --own   # give an alert that joined another record its own
nimbus incident show montecarlo:MXXXXX    # a data trigger reads as the Data Incident Brief (monitored models first)
nimbus incident timeline inc_0123456789abcdef            # what happened, in order
nimbus incident timeline inc_0123456789abcdef --version 1 # what was known at version 1
nimbus incident list --open --cascade     # the open records ranked into cascades
nimbus incident remediate inc_0123456789abcdef            # the proposals, each led by its reversibility label
nimbus incident remediate inc_0123456789abcdef --pick 1   # run one (needs a terminal; you approve at the prompt)
nimbus incident remediate inc_0123456789abcdef --pick 1 --dry-run   # read the target if its row has a reader, predict only if the reader captures; the write never runs
nimbus incident undo act_0123456789abcdef                 # reverse an executed reversible action
nimbus incident undo                                      # reverse the most recent one that can still be undone
nimbus incident advisory on                               # proposals are shown, nothing can be run
nimbus incident debt                      # symbols incidents keep pointing at that nobody has touched
nimbus incident debt --since 400d --untouched 120d --min-incidents 3 --json
nimbus incident findings                  # what the radar and the anomaly baseline noticed (open)
nimbus incident findings --all --json     # open and cleared, as JSON
nimbus incident postmortem inc_0123456789abcdef                 # draft a post-mortem file
nimbus incident postmortem inc_0123456789abcdef --cause 2       # the second listed deployment was the cause
nimbus incident postmortem inc_0123456789abcdef --synthesize    # model rewrites the prose sections
nimbus incident causes --since 90                               # how often the listed order was right
nimbus incident postmortem inc_0123456789abcdef --push confluence --space ENG --parent 12345
nimbus incident update inc_0123456789abcdef               # a stakeholder update drafted from the record
nimbus incident update inc_0123456789abcdef --audience engineers --out update.txt
nimbus incident update inc_0123456789abcdef --synthesize --out update.txt   # the model writes a lead paragraph above the facts
nimbus incident update inc_0123456789abcdef --send slack:C0123ABC --from update.txt  # you approve at the prompt
nimbus incident update --queued                           # drafts the scribe queued
nimbus incident security PXXXXX --since 7d                # the security side: indicators, sign-ins, exposed services
nimbus incident runbook inc_0123456789abcdef              # your runbooks that match the record
nimbus incident runbook inc_0123456789abcdef --runbook pay-rollback --step 3  # you approve at the prompt
```

| Form | What it does |
|---|---|
| `list [--open] [--service <id>] [--source <service>] [--limit <n>] [--cascade] [--json]` | One line per record, newest first by open time (a record whose source records no open time sorts last): id, open time, status, severity, source, bound service (or `(unbound)`), version, title. `--open` keeps open records, `--service` a bound Nimbus service, `--source` one of `pagerduty`, `jira`, `sentry`, `montecarlo`, `bigeye`, `prometheus`, `grafana`; `--limit` 1 to 200 (default 50). Each flag may be given once. `--cascade` adds the open cascade groups after the list (Phase 10 IC4): open records that opened within 30 minutes of one another, each group with ONE root candidate first and the others downstream (a cluster of one is not a cascade). The ranking uses the `depends_on` you declared in `[ci.service.<id>]` / `[metrics.dora.<id>]` (a service that others depend on outranks them whatever the alert times), then a deployment two records both cite, then the earlier open time, and it says "no depends_on is declared among these services; ranked by open time" when nothing is declared. It ranks candidates; it does not prove a cause. Computed live from the open records, never stored. |
| `investigate <id> [--live [--live-budget <seconds>]] [--synthesize] [--json]` | An index-only investigation of one record (Phase 10 IC9a), read-only, **no live call unless you pass `--live`, and no model unless you pass `--synthesize`** (below): the trigger and its binding; the Sentry error issues of the service's declared `sentry_projects` seen in the window (6 hours before the alert to now, or to the close; at most 100 rows, with the number matched among the 5,000 most recently seen issues of those projects that are scanned; a capped scan is a gap), each marked when first seen after the record's deployment started (timing only); the [deployments that may matter](#deployments-that-may-matter); the data-quality context already in the record; the other open records of the same service; the Nimbus actions already linked to the record (the IC4 link); and up to 10 leads in candidate wording ("timing only, not a proven cause"). `## Gaps` names what is NOT read: Datadog monitors, New Relic violations and CloudWatch log search (their state is not in the index; each line says whether the connector is connected), a record not bound to a service, and a service with no `sentry_projects`. A trigger item with no record is assembled first. `--json` prints `{ investigation, markdown }`. With `--live` (terminal only; IPC `incident.investigateLive`; owner ruling 9) it also reads **Sentry now**: one gated, ledgered read per declared `sentry_projects` entry (at most 5) through the gateway, inside one time budget (`--live-budget`, 1 to 60 seconds, default 15) and a result budget (25 issues shown); only unresolved issues of the bound projects that were active inside the incident window are shown, in a `Sentry error issues, live` section marked as not stored, and a read that failed, was refused or ran out of time is a line under `## Gaps` (New Relic and CloudWatch have no live read yet and say so; the alerts of Prometheus, Grafana and Datadog come from the index). The live rows reach a model only if you also pass `--synthesize`. With `--synthesize` (IPC `incident.investigateSynthesize`), the gateway asks its model, only on your command, to rewrite the prose sections (the summary, the Sentry issues, the data-quality context, the other open records); `## What Nimbus did`, `## Leads`, `## Gaps` and `## Data freshness` stay exactly as the index built them (the model's copy of a reserved section is stripped and the canonical block re-attached verbatim; a rewrite is discarded only when the reassembled text still fails the contract or nothing remains after stripping; a synthesized brief with no gaps has no `## Gaps` section), and a line under the text says whether the model was used and by which model, or why this is the deterministic investigation (synthesis off, no provider, a timeout or a discarded rewrite). Uses `[agents] synthesis` and `[llm]`; with no model it is the plain investigation. `--json` returns `{ recordId, version, markdown, synthesis }`. |
| `timeline <id> [--version <n>] [--json]` | The timeline of one record (Phase 10 IC4): its events in time order, each line naming its clock (`source` is the provider's own time, `observed` is when Nimbus saw it): the trigger opening and closing, its state changes (`status`, `severity`, `assignee` and so on, from the index history; an address is shown as a count), the deployment start and finish with its commit, the pull request merge, the CI run, the first and last chat mention (of the 50 newest the record holds), other records opening, and every Nimbus action linked to the record with its verdict and who answered. `--version <n>` shows what was known at that version (the history observed up to then and the actions linked to a version no later than it); an unknown or pruned version exits 1 with `ERR_INCIDENT_VERSION_NOT_FOUND`. Notes at the end say what is incomplete (history that begins after the alert, more than 200 state changes, more than 5,000 linked audit rows). Reads the local index only; nothing leaves the machine. |
| `remediate <id> [--json]` | Phase 10 IC5a: the remediation proposals for a record. Each entry starts with its declared reversibility (`[reversible]`, `[reversibility unknown]`, `[IRREVERSIBLE: <why>]`, or for a row whose undo depends on the call's own before-state, `[reversible only if <condition>; otherwise IRREVERSIBLE]`: the Unleash toggle), then the kind, the tool and its input, the reasons (for a rollback: that Nimbus ran a rollback of the same application here before and it was not undone, and what speaks for and against the deployment it rolls back; never a number), the evidence, the blast radius and the dry-run line. "Not available here" lists what the index cannot derive, with the reason. A listing revives an expired or declined proposal that is still derived. Reads only; no terminal needed. |
| `remediate <id> --pick <n\|prp_...>` | Runs ONE stored proposal on this connection: the gateway re-derives it, claims it and runs its stored tool and input through the normal gate, so the prompt (the typed preview, the target's current state, `Proposed by: the incident engine`, the reversibility label, the blast radius (the bound service, its environment and the services that depend on it through `depends_on`) and, for a Wave 4 write, the typed confirmation) appears in this terminal. Needs a terminal; `--yes`, `-y` and `--script-consent-source` are usage errors, and the gateway declines any answer that did not come from a person. Refused with `ERR_ADVISORY_MODE` in advisory mode, `ERR_PROPOSAL_STALE`, `ERR_PROPOSAL_EXPIRED` or `ERR_PROPOSAL_BUSY` when the proposal is no longer claimable. Exits `0` when executed, `1` when declined or failed, `2` without a terminal. |
| `undo [<act_...>]` | With no id, takes the most recently executed reversible action that has a recorded before-state and has not been undone (by its stable executed-at time, V106; an irreversible or unknown row is skipped), and says `ERR_UNDO_REFUSED` when there is none; the same prompt, human answer and advisory refusal as a named undo apply, so the id only saves you looking it up. Runs the declared inverse of an executed reversible action, built from the before-state recorded with it, through the same gate; once. The prompt shows the action's blast radius as recorded when it ran. `nimbus incident remediate <id>` prints this exact command beside each action of the record that can still be undone. An irreversible or unknown action is refused with its label (`ERR_UNDO_REFUSED`), as is one that changed nothing. Needs a terminal. |
| `advisory on\|off\|status [--json]` | Advisory mode (default off): while on, `remediate --pick` and `undo` are refused before anything happens; proposals are still listed. |
| `debt [--since <n>d] [--untouched <n>d] [--min-incidents <n>] [--limit <n>] [--json]` | Technical debt (Phase 10 IC7b): code symbols in files that at least `--min-incidents` (default 2, 1 to 50) incident records opened in the last `--since` (default 365d, 1 to 3650) pointed at, through their change-lane pull request's changed files, and that have no commit in your local checkout for `--untouched` (default 180d). A file an incident's change touched was touched by that change, so only an incident older than `--untouched` can qualify; with `--since` no longer than `--untouched` the output says so. Reads three bounded `git` calls (`rev-parse`, `ls-files`, `log`) per git-aware `[[filesystem.roots]]` (and CLI-registered root) that tracks the pull request's repository; no path, symbol or repository name ever reaches git's arguments. Each symbol shows its file, root, incident count, last commit date (or `before the history read` when the capped log never reached it) and up to ten incidents; `--limit` 1 to 200 (default 50). Gaps are listed, never silent: repositories no configured root tracks, shallow clones, files with no indexed symbol (`code_index = true` on the root), records with no pull request or whose files are not indexed, a history cap that hid the answer. Exit 1 when no git-aware root is configured; no incident in the window exits 0 and says so. Reads the local index and local git only; nothing leaves the machine. |
| `findings [--all] [--limit <n>] [--json]` | Phase 10 IC8: what the incident engine NOTICED, newest first, open ones before cleared ones (`--all` adds the cleared ones of the last 30 days; `--limit` 1 to 500, default 50). A `radar` finding means an expected event from `[[incident.expect]]` in `nimbus.toml` is overdue (a deploy, a successful CI run, an error-free sync of a connector, or a new item of a service and type, each within its `max_gap`); it clears when the event happens. An `anomaly` finding means a service's hourly count of new error issues, new alerts or failed CI runs is at least `[incident] anomaly_z` (default 3) standard deviations above its own last 14 days (only after 7 days of history), or a connector's sync was unusually slow or large; it clears when the series is back under the threshold. A finding is a record only: nothing is run, posted or sent. You get a local notification with counts only when a pass finds an overdue expectation, or an anomaly on a service you are on call for now. Reads the local index only. Exit 0. |
| `update <id> [--audience stakeholders\|engineers] [--version <n>] [--out <file>] [--force] [--synthesize] [--json]` | Phase 10 IC9b: a short update drafted from the record (the current version, or `--version <n>`) and its timeline, with no model and no provider call: the status, service, severity, start, duration, how many timeline events there are and the last deployment before the alert (timing only, not a proven cause), then a fixed next-update line and `Drafted by Nimbus from the local index at <UTC>. Not checked with the provider.` `engineers` adds the trigger id, an `https:` link, the change lane and the latest 10 events. Provider text is single-lined, chat formatting marks are dropped and `<`/`>` become `‹`/`›`. Printed, or written to `--out` (refused if the file exists unless `--force`). With `--synthesize` (IPC `incident.updateSynthesize`; draft only, never with `--send`), the gateway asks its model, on your command only, for ONE short lead paragraph above the update. The facts and the `Drafted by Nimbus ... Not checked with the provider.` footer stay exactly as drafted (anything the model writes in their place is discarded), the lead has chat control sequences, formatting marks and control characters removed and is capped at 600 characters, and a line on stderr says the first paragraph is the model's and which model, or why this is the deterministic update (synthesis off, no provider, a discarded rewrite). Nothing is posted: read it, edit it if you like, and send it with `--send ... --from <file>` as before. The scribe stays model-free. |
| `update <id> --send slack:<channel-id>\|teams:<team-id>/<19:...channel-id> [--from <file>]` | Posts the draft (or the file, at most 12,000 characters) as ONE channel message through the Slack or Teams post write, as your own action linked to the record: refused before any prompt for a channel ChatOps listens on, a broadcast mention or remote content (and whenever the ChatOps bindings cannot be read); otherwise the typed preview appears in this terminal and only a person's answer counts (no `--yes`). A Slack destination must be a channel (`C...`) or private channel (`G...`) id; a DM or user id is a usage error. Exits `0` when sent, `1` when refused or declined (nothing posted), and `1` with "Delivery is uncertain" when the call failed after it was sent (a timeout, an oversized reply): the message may have been posted, so check the channel before sending it again. |
| `update --queued [--json]` | The drafts the scribe queued (`[incident.scribe] enabled = true`, default off: one per new record version, newest 200, never posted by itself), each with the command that renders it. A queued entry holds only the record id, the version and the time; an erased record's entry disappears. |
| `show <id> [--own] [--json]` | The record's Markdown (the live `## Cascade` block follows it when the record is one of two or more open records inside a 30-minute window; it is never stored in the record; `## Deployments that may matter` follows too, see [below](#deployments-that-may-matter)) (the summary, the service, the last deployment before the alert with its pull request and CI run, chat, earlier incidents, who is on call, concurrent records, history, then `## Gaps` and `## Data freshness`) and a footer `Record <id> v<N>, assembled <UTC> (<age> ago), last checked <UTC>`. An id that is a trigger item with no record (it was below the automatic severity rule, or not yet assembled) is assembled on demand and the output says so. An alert of a monitoring tool that joined another record shows that record and says so; `--own` gives it a record of its own, for good (only for such an alert, not for a page or a record id). When other tools reported the same outage, `## Also reported by` lists them after the summary. `--json` prints the `incident.get` result. |
| `postmortem <id> [--cause <number>\|none\|unsure] [--out <file>] [--force] [--template <file>] [--synthesize] [--json]` | A post-mortem draft for a resolved incident (Phase 10 IC7a), written to `--out` (default `<dataDir>/postmortems/<record id>.md`, directory `0700`, file `0600`; it refuses to replace a file unless `--force`, so your edits are not overwritten). Sections: Summary, Impact window, Timeline, Candidate causes (the [deployments that may matter](#deployments-that-may-matter) with the reasons for each; candidates only, never a stated cause; in a terminal it asks which one was the cause, see [below](#which-deployment-was-the-cause)), Contributing factors, What we did, Action items, Decision log (every Nimbus action linked to the record, with the decision, who answered and the prompt as the audit row kept it), `## Gaps`, `## Data freshness`. Deterministic and byte-identical for one record version; no model unless `--synthesize` (the gateway's `[agents].synthesis` decides local or remote; Timeline, Candidate causes, Decision log and the disclosures are kept verbatim and any failure gives the deterministic draft; the outcome is printed on stderr). A record whose trigger is not closed exits `1` with `ERR_POSTMORTEM_NOT_RESOLVED`. `--template <file>`: Markdown with `{{summary}}`, `{{impact_window}}`, `{{timeline}}`, `{{candidate_causes}}`, `{{contributing_factors}}`, `{{what_we_did}}`, `{{action_items}}`, `{{decision_log}}` (each at most once; anything else in braces, a control or bidi character or a file over 64 KiB is refused); `## Gaps` and `## Data freshness` are always appended. `--json` prints the reply instead of writing. |
| `causes [--since <days>] [--json]` | How often the deployment that Nimbus lists first was the cause, over the closed incidents of the last 365 days (or `--since`, 1 to 3650). Counts only, from the local index; see [below](#which-deployment-was-the-cause). |
| `postmortem <id> --push notion --parent <page-id>`<br>`postmortem <id> --push confluence --space <key> [--parent <id>]`<br>`[--file <file>] [--title <t>]` | Pushes your edited draft (default: the draft path above) to a new page through the existing page-create write rows, as YOUR action: the typed preview of the create appears here as an ordinary approval (this command has no `--yes`), the tribal-KB and remote-content refusals apply first, and a denial writes nothing and exits `1`. The first line `# title` is the page title (or `--title`). Notion creates a page with its title and then appends the body as a second approval; if you decline the second, or it fails, the page exists WITHOUT its body, the command prints its id and exits `1`. A Markdown image is refused; raw HTML is escaped; only http and https links keep their target; Notion takes at most 100 blocks. Both actions carry the incident link, so they appear in `nimbus incident timeline` and `nimbus audit replay`. |
| `runbook <id> [--runbook <name>] [--json]` | Phase 10 IC6: your runbooks (`<configDir>/runbooks/*.toml`) that match the record, each step with its kind, tool, parameters (as written, placeholders and all), declared reversibility and wave for an action, and its state on this record (`done`, `ok`, `denied`, `failed`, `running`). `--runbook` shows that one runbook even when it does not match (marked so). Files the gateway refused are listed by name with the reason. Reads only; no terminal needed. |
| `runbook <id> --runbook <name> --step <n>` | Runs read or action step `n` on this connection. The gateway fills the parameters from the record's typed fields only (`{service}`, `{trigger.source}`, `{trigger.provider_id}`, `{opened_at}`, `{opened_at_ms}`, `{deploy.sha}`, `{binding.argocd_app}`, `{binding.deploy_environment}`; a title or any other provider text can never be a parameter, and a value with characters outside `A-Z a-z 0-9 . _ : / @ + -` refuses the step) and runs ONE action through the normal gate, so the prompt (`Proposed by: runbook <name>, step <n>`, the typed preview, the target's current state, the reversibility and, for a Wave 4 write, the typed confirmation) appears in this terminal. A read step prints the connector's reply (at most 16 KiB; it is not stored). Needs a terminal; `--yes`, `-y` and `--script-consent-source` are usage errors, and the gateway declines any answer that did not come from a person. An action step is refused with `ERR_ADVISORY_MODE` in advisory mode. Exits `0` when done, `1` when declined, refused or failed, `2` without a terminal. |
| `runbook <id> --runbook <name> --done <n>` | Marks check step `n` done on this record. A read or action step cannot be marked done (`ERR_RUNBOOK_STEP_KIND`). |

A runbook file:

```toml
name = "pay-rollback"
description = "Roll the payments app back"

[match]
services = ["payments"]        # bound service ids; empty means any
sources = ["pagerduty"]        # trigger sources; empty means any
title = "latency"             # a case-insensitive substring of the trigger title

[[steps]]
kind = "check"
text = "Open the payments dashboard"

[[steps]]
kind = "read"
service = "argocd"
tool = "argocd_get"
params = { name = "{binding.argocd_app}" }

[[steps]]
kind = "action"
tool = "argocd_app_rollback"
params = { name = "{binding.argocd_app}", id = 6 }
```

A runbook cannot set approval behaviour (`approve`, `auto`, `yes`, `standing`, `confirm`, `delegate` and the like refuse the file), name a bound write (the commits, the infrastructure applies, the Kubernetes apply) or a write refused on every door, or read with a write tool. An edited runbook starts with no step state. Write a date or a time as a quoted string: the file is refused otherwise.

**Exit codes.** `list` exits `0` with records or with none (the text names which trigger connectors are connected), and `1` when no incident source is connected at all (`--json` always prints the `status`, `ok`, `none` or `no_data`, so a script reads the state, not only the exit code). `show` exits `0` with a record and `1` when nothing is indexed under the id, the id is ambiguous (the message names the candidates; use the full item id) or the item is not an incident source. Text from the index (a title, a chat message) is stripped of control characters before it reaches the terminal.

**Owner surfaces only.** `incident.list`, `incident.get`, `incident.timeline`, `incident.investigate` and `incident.assemble` answer only a connection that declared `cli` or `ui`; every other kind (`mcp`, `http`, `chatops`, `fleet`, `push`, an undeclared client) gets `ERR_INCIDENT_FORBIDDEN_CLIENT`, and a paired LAN peer cannot call them at all. The desktop renderer's allowlist includes `incident.list`, `incident.get` and `incident.timeline`; `incident.assemble` and `incident.investigate` are not on it. A record holds capped titles of items from several services, so it is shown to your own surfaces only. `incident.assembled` is a gateway event (`{ recordId, version, status }`, never a title): `nimbus tail --filter incident` follows it.

**Configuration** (`nimbus.toml`; a bad value falls back to that key's own default and `nimbus config explain` names it, nothing is clamped):

| Key | Default | Meaning |
|---|---|---|
| `[incident] enabled` | `true` | `false` stops ONLY the automatic assembly after a sync, a security threat's new record included. `nimbus incident show`, `incident.assemble`, the on-call push's own assembly of a candidate (so a page is never dropped), the reads, retention and erasure keep working; a widened `[oncall.push] sources` has no candidates until records exist. |
| `[incident] severities` | `[]` | `[]` keeps the per-source defaults (PagerDuty `p1` plus `[pagerduty] severity_p1_aliases`, JSM `p1`, Sentry `fatal`, Monte Carlo `sev1` and `high`, Prometheus, Grafana and Datadog `critical`, `page` and `p1`; a CloudWatch alarm always counts as `critical`); a non-empty list REPLACES them for every source, so add `critical` (for Datadog's priorities `p1`) to a list of your own if you want records from these four. It decides what is ASSEMBLED and never what is pushed. |
| `[incident] guardduty_severities` | `["critical", "high"]` | Which threats of Amazon GuardDuty open a record by themselves (`critical`, `high`, `medium`, `low`); `[]` = none. `[incident] severities` does not count for them. |
| `[incident] bigeye_sla_statuses` | `[]` | Bigeye `slaStatus` values (lower-cased) that make a Bigeye item trigger; Bigeye has no severity, so it never auto-triggers without this. |
| `[incident] retention_days` | `365` | 7 to 3650; records older than this (by open time, or by assembly time when the source gives none) are pruned daily with the pushed briefs built from them. |
| `[incident.scribe] enabled` | `false` | Phase 10 IC9b: `true` queues one update draft per new record version (metadata only, under `<dataDir>/incident-drafts/`, newest 200; `nimbus incident update --queued`) and shows a counts-only notification at most once per 10 minutes. Nothing is ever posted by the scribe. |
| `[incident] data_schema_lookback_hours` | `24` | 1 to 168; how far BEFORE a data incident's open time the Data Incident Brief looks for warehouse schema changes of the monitored tables and their one-hop upstream models (the window runs on to the assembly time, at most 24 hours after the open time). A value outside the range falls back to 24 with a warning |
| `[incident] lookback_days` | `7` | 1 to 90; how far back a never-assembled item is picked up automatically (the first sync after the upgrade assembles at most 200 items per source, 20 per pass). An older item is assembled on demand by `show`. |
| `[incident] anomaly_z` | `3` | Phase 10 IC8: 3 to 20; how many standard deviations above a service's own last 14 days an hour of new error issues, new alerts or failed CI runs must be to become an `anomaly` finding (only after 7 days of history; the deviation is divided by the standard deviation floored at 1, so a series that is always zero needs that many events in one hour). |
| `[[incident.expect]]` | none | Phase 10 IC8: one table per expectation the radar checks every 15 minutes: `kind` (`deploy`, `ci_success`, `sync` or `item`), `service` (a `[ci.service.<id>]` id for `deploy` and `ci_success`, a connector id for `sync`, the connector service for `item`), `type` (the item type, `item` only) and `max_gap` (`<n>m`, `<n>h` or `<n>d`, 15m to 30d). At most 100; a bad or duplicate entry is skipped with a warning. An overdue expectation is a `radar` finding (`nimbus incident findings`) and a counts-only notification. |
| `[ci.service.<id>] chat_aliases` | derived | When non-empty, the ONLY terms searched in chat for that service (3 to 64 characters, at most 50 entries, no control characters); by default the service id, its Sentry slugs and its repository names. Also accepted under `[metrics.dora.<id>]`. |
| `[ci.service.<id>] feature_flags` | `[]` | Phase 7 slice 14: feature flags bound to this service for `nimbus cost why`, as `launchdarkly:<project>`, `launchdarkly:<project>:<flag>` and likewise `unleash:`, `split:` and `flagsmith:`. The project part is what the flag's id starts with: the LaunchDarkly project key, the Unleash project id, the Split workspace id, the Flagsmith numeric project id. Statsig has no project part (a Console key is one project): its bindings are `statsig:gate[:<id>]` and `statsig:dynamic_config[:<id>]`, and any other Statsig binding is an error. Each part is 1 to 128 characters of letters, digits, `.`, `_` and `-`; at most 50 entries; an invalid entry is an error naming `[block.id].feature_flags`. Also accepted under `[metrics.dora.<id>]`. |
| `[ci.service.<id>] argocd_apps` | `[]` | Phase 10 IC5a: the Argo CD application names bound to this service (lower-case alphanumerics, `-` and `.`, at most 50). `nimbus incident remediate` proposes rolling one back to the history entry before the one the correlated deploy created; with none bound the rollback is listed "not available here". Also accepted under `[metrics.dora.<id>]`. |

**One record per outage.** A severe alert from Prometheus, Grafana or Datadog, or an alarm from CloudWatch that a service names in `cloudwatch_alarms`, joins the record of a PagerDuty incident or Jira Service Management alert of the same service that has a record (by default a P1) and began within 30 minutes of it, or of an earlier alert that has a record. If the service is linked to one of those two tools, Nimbus first waits until it has read the pages of the 10 minutes after the alert began: about 10 to 12 minutes with PagerDuty, up to about 16 with Jira, and 30 at most when they cannot be read. Otherwise the alert opens its own record at once, also when there is a page that gets none, for example one without a priority; the record then lists that page. Muted alerts, alerts of another environment and those that were over or more than a day old when Nimbus first read the tool open none.

### Deployments that may matter

`nimbus incident show`, `investigate`, `postmortem` (under *Candidate causes*), the pushed on-call brief and the Incidents page of the desktop app list the deployments that started in the window before the alert: those of the service, and those of the services it directly depends on (`depends_on`). The window is the service's `incident_window_minutes`. At most five of each are listed, newest first, and the rest are counted. There is no score and no model: every line is a fact from the index.

| Heading | What it holds |
|---|---|
| *More than timing* | Deployments of this service that were undone after the alert: Nimbus ran a rollback of it, an earlier commit was deployed again, or its revert was merged |
| *Timing only* | Every other deployment of this service in the window |
| *Services it depends on* | Deployments of those services, each marked "timing only" or "undone afterwards" |

**The reasons under a deployment:** how long before the alert it started, and whether it was the last one of its service; the alert came while it was still rolling out; new Sentry errors first seen after it started and before the alert (needs `sentry_projects`); its CI run failed. Two speak against it and say so: it was reported as failed or cancelled, or it shipped the same commit as the last successful deployment before it (the same commit within ten minutes counts as one rollout reported in parts). A deployment that failed replaces nothing: errors after it are listed under it and under the one before it.

**What it does not say:** that a deployment caused the incident. Undoing a deployment is often a precaution. An older record gets its list worked out when you open it, from today's settings, and the list says so; a post-mortem then also names the deployment the record itself holds, when the list does not.

**Send the run id with a deployment report** (`run-id` of the annotate action). Without it a later deployment of the same commit replaces the earlier one, so Nimbus cannot see that a deployment was undone; the list names how many were reported that way.

### Which deployment was the cause

`nimbus incident postmortem` asks it, once the incident is closed and deployments are listed for it: one of them, *None of these*, or *Not sure yet*. Enter without a mark chooses *Not sure yet*, which stores nothing. The draft then shows your answer under *Confirmed by you*, and so do `nimbus incident show` and `investigate`. Run the command again to change the mark, or to remove it; each change is a line in the audit log. A draft that is there already stays as you edited it, unless you pass `--force`: the mark alone is stored. Esc or Ctrl+C ends the command: nothing is marked, no file is written and no model is asked.

- `--cause <number>`, `--cause none` or `--cause unsure` (which removes the mark) answers without the question, for a script. The number is the place in the list the question shows (the service's own deployments first, newest first), not the place under a heading. A new version of the record can change that list, so the command prints the title it marked. A wrong number prints the list and writes nothing.
- With `--json`, or without a terminal, nothing is asked.
- The mark belongs to the incident and stays when its record gets a new version; the draft then says which version you marked. It goes with the record, and when you delete the data of what reported the deployment.
- Only you can set it, from this command line. No model sees the list or the mark, and the mark changes no order and proposes nothing.

`nimbus incident causes` counts what is known about closed incidents, in three groups that are never added up: marked by you, undone by people before the incident closed, and undone by a rollback Nimbus ran. For each it says how often the last deployment was the one, an earlier one, one of a service it depends on, or none. From 10 usable incidents on, it also tries two other orders on the same incidents: passing over deployments reported as failed, and passing over those that brought no new commit.

**How to read it.** Nimbus offers a rollback only for the last deployment, so its own rollbacks favour that one; and you mark a cause after seeing the list in its present order. The report changes nothing by itself. An incident with one listed deployment, with several undone ones, with a marked one that is no longer listed, or with *None of these* said of an earlier version says nothing about the order and is counted apart. When Nimbus's rollback brought an earlier commit back and your pipeline reports that as a deployment, it counts as Nimbus's, not as people's. At most the 2,000 newest incidents are read. Records of security threats are not in it.

### Security threats

With [GuardDuty switched on](./security.md#aws-security-services-aws_security), every open threat of a severity in `guardduty_severities` gets a record of its own, within about 2 minutes after Nimbus read it. A notice on your computer says how many are new and how severe the worst is; it does not say what they are. When very many come at once it comes at the beginning, once an hour, and at the end. `nimbus incident show` prints the finding, its severity, when it began, the service (from the resource's `service` tag) and what belongs to the same attack. `nimbus incident security <id>` has the person, the addresses, the sign-ins and the deployments around it.

**Who sees these records.** You, in this command and in the desktop app. The editor extension, chat, outside agents, colleagues' gateways, the HTTP API, `nimbus oncall handoff`, the scorecards and the on-call push do not (invariant I75), which is also why `guardduty` is no value of `[oncall.push] sources`. The finding itself is an item in your index, like a Wiz finding: whoever may search the index can find it.

**When one closes.** When the threat is archived in GuardDuty, is no longer there, or is no longer watched by Nimbus (its Region left the settings, or GuardDuty was switched off there or in `nimbus.toml`; the last one counts from the next start of the gateway). The record says which. `[incident] enabled = false` opens no new ones and still closes these. Closed does not mean that the attack is over.

**Which threats open none by themselves:** one that was already older than a day when Nimbus first read its Region, until there is new activity; one that is part of an attack sequence that has an open record or is to get one (when you archive the sequence and not its parts, each part gets its own); one that began longer ago than `retention_days`. `nimbus incident show guardduty:<finding id>` makes a record for any of them. `timeline`, `investigate`, `remediate`, `runbook`, `postmortem` and `update` are about outages and refuse a threat. A page about the same threat is a second record, and the list in the desktop app does not refresh by itself when a record is made.

**Bounds.** A record is a snapshot at its version's assembly time; the chat lane is a literal phrase match; the change lane covers GitHub pull requests only (a GitLab or Bitbucket repository gets a gap); Monte Carlo, Bigeye and Jira Service Management reply shapes are checked against documentation only; and a deployment is listed for its timing, never as a proven cause.

---

## `nimbus flags list|show`

Your indexed feature flags, and which are stale, from the local index only (Phase 8 S2a).

```bash
nimbus flags list [--stale] [--service <id>] [--environment <env>] [--limit N] [--json]
nimbus flags show <service:key | key> [--json]
```

A LaunchDarkly flag is stale when it is on in every environment and unchanged for `[flags] stale_after_days` (default 90, valid 1–3650), or marked temporary and as old; an Unleash flag when Unleash marks it stale; a Flagsmith flag on in every environment and as old (once its per-environment state is indexed, Phase 8 S2b); a Statsig gate when Statsig marks it `STALE` (rule `statsig-stale`); other Statsig gates are counted as not judged. A Flagsmith flag with per-environment state but no change time is unverifiable. A Statsig dynamic config is listed as `not_applicable` and never judged. A Split flag (Phase 8 S2d) is stale under `split-single-treatment` when every environment serves one and the same treatment to everyone (not killed, no prerequisites, no whitelisted keys or segments, no targeting rules, full traffic allocation, a single 100% default bucket) and it is unchanged for `[flags] stale_after_days`; unlike LaunchDarkly and Flagsmith, where a flag off everywhere stays fresh, a split serving `off` to everyone everywhere is stale too (its code has one branch). It is stale under `split-killed-everywhere` when it is killed in every environment and as old. A Split flag is judged only when its workspace had at most 10 environments, every environment's definitions were read in full and the split has a state in each; otherwise it is not judged. Flagsmith flags whose per-environment state is not indexed, and Split flags without a complete state, are listed as not judged, and a LaunchDarkly flag with no change time as unverifiable; the report line after a list of flags counts both. Two answers carry no report line: a service that binds no flags prints that note instead, and an index with no flags at all says no feature flags are indexed (and which connectors provide them). A list cut by `--limit` says `showing N of M`. `--service` reads the service's `[ci.service.<id>] feature_flags` binding: an unknown id exits 1, and a service that binds no flags says so. `show` of an unknown key exits 1; a bare key that two services share asks for `<service>:<key>`. Stale flags also appear in the morning briefing (`[briefing] sections`, id `flags`).

```toml
[flags]
stale_after_days = 90
```

## `nimbus services list|show`

Your services, from the local index only (Phase 8 S1d-1, S1c): every service declared in `nimbus.toml` (`[ci.service.<id>]` / `[metrics.dora.<id>]`), every Component from a connected Backstage server, and every Backstage Component found in a `catalog-info.yaml` of a fetched repository.

```bash
nimbus services list [--owned-by <team>] [--declared] [--source nimbus.toml|backstage|catalog-info|CODEOWNERS] [--limit N] [--json]
nimbus services show <id> [--json]
```

Each owner is printed with where it came from: a Backstage server's Component (`nimbus connector auth backstage`, Phase 8 S1c) first, then a `catalog-info.yaml` Component's `spec.owner`, else the catch-all rules of the repository's CODEOWNERS. A declared service whose repositories have not been fetched yet shows `— (CODEOWNERS not fetched)`, not "none" (an unreachable repository shows `— (repo files could not be fetched)` with the reason in `show`, and a Bitbucket-only service `— (CODEOWNERS is read only from GitHub and GitLab)`); the repository files are fetched by the GitHub and GitLab syncs (at most every six hours per repository), and the list ends with how many declared services are still waiting. `--owned-by` matches case-insensitively; a Backstage group can be named in full (`group:default/payments-team`) or short (`payments-team`, read as `group:default/payments-team`), a user as `user:<name>`, and a CODEOWNERS owner exactly as written (`@acme/payments`). `--declared` lists only `nimbus.toml` services; `--source` only services with a field from that source. A list cut by `--limit` says `showing N of M`. `show` of an unknown id exits 1. A Backstage Component is matched to a declared service by `catalog_ref = "[kind:][namespace/]name"` in `[ci.service.<id>]` / `[metrics.dora.<id>]` (kind defaults to `component`, namespace to `default`), else by name for a service with no `catalog_ref`; `show` prints `catalog_ref:`. A Backstage-only Component is its own service, named `<namespace>/<name>` when its name is taken.

## `nimbus statuspage draft`

A static status page generated from the local index, for you to review and publish. It writes ONE local HTML file and does nothing else: no upload, no network, no connector call, no model, no HITL action. Publishing is your act.

```bash
nimbus statuspage draft                          # writes ./nimbus-status.html
nimbus statuspage draft --out status/index.html --force
nimbus statuspage draft --service payments --titles
nimbus statuspage draft --out - > page.html      # to stdout
nimbus statuspage draft --json                   # the page model, no HTML
```

| Flag | Meaning |
|---|---|
| `--out <file>` | Output path (default `nimbus-status.html` in the current directory). `-` writes the HTML to stdout. |
| `--force` | Overwrite an existing file. Without it the command refuses and exits 1. |
| `--service <id>` | Restrict the page to a configured service (`[metrics.dora.<id>]` / `[ci.service.<id>]`); repeatable. Filters incidents, on-call and the scorecard. |
| `--title <text>` | The page heading and `<title>` (default `Service status`). |
| `--titles` | Include incident titles (default: `Incident <short id>` only). E-mail addresses and URLs are removed from a title. |
| `--links` | Include a link to PagerDuty incidents (default: none; no URL of a source system appears). |
| `--json` | Print the page model as JSON instead of writing HTML. |

The page lists open PagerDuty incidents and Jira Service Management alerts (short id, status, severity, bound service, opened time), who is on call now, and a 30-day DORA scorecard per configured service, with a footer that says when it was generated, which sources it read, how old each sync is and what is missing. It never contains an e-mail address, an incident body or assignee, or a repository name; an on-call person is shown by display name only. "No open incidents" and "no incident data is indexed" are different statements, and a scorecard cell without data says so instead of printing 0. The file starts with a comment and a visible banner, `Draft generated by Nimbus on <date>. Review before publishing.`; delete the banner element when you publish. The command uses the gateway method `statuspage.model`, which is CLI-only (not callable over the LAN, not in the desktop allowlist).

## `nimbus iac drift [--workdir <dir>] [--json]` / `nimbus iac drift --latest [--json]`

Phase 10 IaC drift D2 (owner rulings OR-DRIFT-1 and OR-DRIFT-2). A read-only Terraform drift check of the directories you approved with `nimbus connector writes enable iac --wave 4 --workdir <dir>`. For each one it runs `terraform plan` under the same sandbox profile as an apply's plan (that directory's granted cloud credentials and hosts), asks nothing and applies nothing, and prints what Terraform reports as changed or deleted outside Terraform: object addresses and attribute NAMES, never a value.

```bash
nimbus iac drift                              # check every approved workdir now
nimbus iac drift --workdir /srv/infra/prod    # one workdir, its exact approved spelling
nimbus iac drift --latest                     # the stored findings, without running a check
nimbus iac drift --json
```

- One line per workdir: `DRIFT` with the number of objects changed outside Terraform and the objects under it, `CLEAN` (`none reported by terraform`, never "no drift"), `BUSY` (another run holds the workdir) or `FAILED` with a fixed reason. Each line also says how many changes an apply would make now; those are counted, never shown or applied.
- Exit `0` when every workdir is clean, `1` when any shows drift, failed or was busy, `2` on a usage error; `--help` prints the usage and exits `0`. A workdir whose check could not complete is recorded `FAILED` and the others are still checked.
- The latest finding per workdir is kept in `<dataDir>/iac-drift/latest.json` (no migration).
- **Scheduled checks (off by default).** Set `[iac.drift] schedule = "<cron>"` (five fields, no schedule under five minutes) and optionally `tz = "<IANA zone>"` (default: this machine's) in `nimbus.toml`. A scheduled run checks every approved workdir. The schedule is armed when the gateway starts; a fire due while a check was running is skipped, a fire more than two and a half minutes late (the machine slept) is skipped, and missed fires are not caught up. When a workdir's drift appears or its count differs from the last check that observed it (a `BUSY` or `FAILED` check in between observes nothing), it raises one local OS notification, `<N> objects changed outside Terraform in <workdir>`, with no object names or values. `notify = false` turns the notification off. A demo gateway never schedules.
- **Reach.** `iac.driftCheck` answers only a connection that declared itself the CLI; `iac.driftLatest`, a read of the stored findings, also answers the desktop (its Infrastructure page lists the latest finding per directory, names never values, and starts nothing). Neither answers an MCP agent, ChatOps, the local HTTP API or a LAN peer, and the demo root refuses both. The model and outside agents cannot start a check. Every plan and show read is audited and recorded in the egress ledger.
- **Stated bounds.** The connector has no `terraform plan -refresh-only` tool, so the check runs a normal plan, which refreshes the same way and reports the same drift. A plan runs the directory's providers with the granted credentials, so the bound recorded for applies (a malicious provider or `local-exec` in an approved directory can send the credential out where the sandbox cannot confine the network) applies to a drift check too. Accepting drift into state is the write row `iac_terraform_apply_refresh_only` (Phase 10, OR-S4-DRIFT, connectors 0.16.0): a `terraform plan -refresh-only` the gateway settles itself, shown as the drift (objects and attribute names, never values) with zero planned changes and the plan hash, approved by typing `iac/accept-drift <dir>`; a plan that would change any infrastructure is refused. It is never offered to the model and refused on the MCP act door, and you run it yourself with `nimbus iac accept-drift --workdir <dir>` (below). Reverting drift is the ordinary apply, whose preview lists the drift.

## `nimbus iac accept-drift --workdir <dir> [--json]`

OR-S4-ACCEPT-DRIFT (2026-11-24). Accepts the drift `nimbus iac drift` found into the Terraform state of one approved workdir (its exact stored spelling). The gateway makes a `terraform plan -refresh-only`, fixes its identity itself, refuses it unless it holds no planned change and no provider action and its drift is listed in full, and shows you the drift (object addresses and attribute NAMES, never values) with the plan hash. You approve by TYPING `iac/accept-drift <dir>` exactly; the apply then updates the state and changes no infrastructure.

```bash
nimbus iac accept-drift --workdir /srv/infra/prod
```

- **A person only.** The command needs an interactive terminal (exit 2 otherwise, nothing sent). `--yes`, `-y`, `--script-consent-source` and any extra flag are usage errors, an approval whose source is not a person (a script, an older client) is declined (exit 2), and no delegate, standing rule or ChatOps channel can approve it.
- **Exit codes.** `0` accepted, `1` declined by you, refused by the gateway (for example `prepare: the plan changes infrastructure, so it cannot be accepted as drift`, `prepare: the plan would change nothing`, an unapproved directory) or failed, `2` usage, no terminal, or a non-person approval.
- **Reach.** `iac.acceptDrift` answers only a connection that declared `cli`; the `iac` namespace is LAN-forbidden and not on the Tauri allowlist; a demo gateway refuses it. The model is never offered the row and an outside agent cannot propose it. Every plan, show and apply read is audited and ledgered.
- **Stated bounds.** The refresh-only plan JSON follows HashiCorp's documented format and is not verified against a live Terraform; the apply runs the directory's providers with the granted credential, so the bound recorded for applies applies; the state is rewritten and Nimbus does not undo it.
