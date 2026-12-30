# Cost

What cloud, CI and AI services cost, who caused it, budgets, anomalies and reports, and every cost setting. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

## `nimbus cost anomalies`

Which days of cloud spend jumped over their recent baseline, judged from the daily cost series the index already holds (today the Vantage sync). It makes **no provider call**, sends nothing and uses no model; it only reads the local index. Detection only: there is no notification yet.

```bash
nimbus cost anomalies
nimbus cost anomalies --days 7
nimbus cost anomalies --service vantage --json
```

| Flag | Description |
|---|---|
| `--service <id>` | One cost service (`vantage`, `opencost` or `kubecost`). Omit it for every indexed cost service. |
| `--days <1-30>` | Judge each of the newest N complete UTC days, each against its own baseline (default 1). |
| `--json` | Print the result object (`status`, `judgedDayMs`, `daysChecked`, `baseline`, `thresholds`, `counts`, `anomalies`, `anomaliesTruncated`, `gaps`) on one line, with the same exit codes. |

**The rule.** A series' day is anomalous when its amount is at least `[finops] anomaly_ratio` times the mean of the 7 UTC days before it **and** exceeds that mean by at least `[finops] anomaly_min_amount` (in the series' own currency). Only complete days count: the last three days of a series are provisional (the vendor may restate them) and are never judged and never in a baseline; the judged day is the newest complete day in the index. A day with no row is not a zero: the baseline is the mean of the days that exist, and with fewer than 5 of the 7 present the series is skipped as "not enough history", never reported as normal. A zero or negative baseline has no ratio, and only the absolute floor decides. A series that reports in more than one currency is skipped.

**Statuses and exit codes.** `anomalies` (exit 0): the anomalous days, largest excess first (at most 100 listed). `ok` (exit 0): at least one series was checked and none is anomalous. `insufficient_history` (exit 1): no series had enough history to be checked, so nothing can be ruled in or out. `no_data` (exit 1): no cost rows are indexed, or every day is still provisional; the gap says which. The text always names the judged day or days, the baseline window, the two thresholds and how many series were skipped and why.

**Bounds.** Amounts are the vendor's, not verified against a live account. History begins when the first sync ran (45 days at most), so a new series needs a week of rows first. The IPC method is `cost.anomalies` (the whole `cost` namespace is LAN-forbidden; it is not on the desktop allowlist). Series names are vendor strings and are stripped of control characters before printing.

## `nimbus cost waste`

Orphaned and idle cloud resources among the recommendations your FinOps vendor already made (today the Vantage sync's indexed recommendations). It makes **no provider call**, sends nothing, uses no model and **deletes, queues or proposes nothing**: cleaning up is your own action in the cloud console or CLI.

```bash
nimbus cost waste
nimbus cost waste --kind unattached
nimbus cost waste --service vantage --json
```

| Flag | Description |
|---|---|
| `--service <id>` | One cost service (`vantage`, `opencost` or `kubecost`). Omit it for every indexed cost service. |
| `--kind <kind>` | List only one kind: `unattached`, `idle`, `orphaned_snapshot` or `empty_environment`. The waste count still covers every kind. |
| `--json` | Print the result object (`status`, `lastSyncedMs`, `counts`, `byKind`, `totals`, `candidates`, `candidatesTruncated`, `gaps`) on one line, with the same exit codes. |

**What counts as waste.** Each recommendation is classified by a keyword table over the vendor's type, category and description: unattached volumes, disks and IPs; idle or unused instances, databases and load balancers; orphaned or old snapshots and images; empty or abandoned environments and clusters. Rightsizing, reservations, savings plans and commitments are counted as "other" and not listed. The table is a heuristic over vendor strings that have not been checked against a live account, and the output says so.

**Savings.** Estimated monthly savings are the vendor's, summed per currency and never across currencies (a figure with no currency is its own bucket). A candidate with no estimate is counted as "no estimate", never as zero. Candidates are listed grouped by currency, largest saving first (at most 100; the rest are counted).

**Statuses and exit codes.** `waste` (exit 0): at least one candidate. `no_waste_found` (exit 0): FinOps data is indexed but no recommendation reads as waste (with `--kind`, none of that kind: recommendations of other kinds may still be waste, and the waste count still includes them); that does NOT mean your cloud has none, because nothing here scans the cloud. `no_data` (exit 1): no FinOps row of any kind is indexed. Notes name each cost service whose recommendations were last synced more than 24 hours ago, and cost rows indexed with no recommendations (the recommendation drain may have failed).

**Bounds.** Only what the vendor recommends is visible: no cloud inventory is indexed and no resource ids are shown (a recommendation carries only a count of affected resources). The IPC method is `cost.waste` (the whole `cost` namespace is LAN-forbidden; it is not on the desktop allowlist). In the text output, vendor strings are stripped of control and direction-control characters and cut to 200 characters. The `--json` output carries the vendor strings unchanged (JSON escaping covers control characters, not direction-control characters, and nothing is cut), so treat them as untrusted text. Only `http(s)` documentation links are kept, in both outputs.

## `nimbus cost budget create` and `nimbus cost anomaly answer`

Two cost writes that only you can start: no model, agent, workflow or standing rule may.

```bash
nimbus cost budget create datadog --file ./budget.json
nimbus cost anomaly answer crn:1234:cost-anomaly/2027-01-04/AmazonEC2 expected
```

**`budget create <service> --file <budget.json> [--json]`** makes a budget at the vendor. The file holds one JSON object, at most 256 KiB. The approval prompt shows every field that will be sent, and you approve it by typing `<service>/create budget <name>`, so the name must be plain text: no leading, trailing or doubled space. A field the service does not have, or a `null`, is refused before you are asked; a value the connector does not accept is refused after you approve, and nothing is made.

| Service | Fields (`?` = optional) |
| --- | --- |
| `aws` | `name`, `amount`, `currency`, `timeUnit?`, `alerts?` (each `type` ACTUAL or FORECASTED, `thresholdPercent`, `emails`) |
| `azure` | `scope`, `name`, `amount`, `timeGrain?`, `startDate` (the first of a month), `endDate?`, `alerts` (each `threshold`, `thresholdType?`, `operator?`, `contactEmails?`, `contactGroups?`) |
| `gcp` | `billingAccountId`, `displayName`, `amount?`, `currency?`, `lastPeriodAmount?`, `calendarPeriod?`, `customPeriod?`, `projectNumbers?`, `thresholds` (each `percent`, `basis?`), `notificationChannels?` |
| `vantage` | `name`, `workspaceToken?`, `costReportToken?`, `type?`, `unit?`, `periods` (each `startDate`, `endDate?`, `amount`), `cadence?` |
| `kubecost` | `name`, `budgetType`, `values`, `interval` (weekly or monthly), `intervalDay?`, `spendLimit` |
| `cloudzero` | `name`, `viewId`, `monthlyLimits` (each `month`, `amount`), `alerts?` (each `percent`, `enabled`) |
| `datadog` | `name`, `metric`, `filters?`, `groupBy?`, `entries` (each `month`, `amount`, `tags?`) |
| `cloudhealth` | `name`, `cloud` (AWS, AZURE or GCP), `fiscalStart`, `entries` (all 12 months, each `month`, `amount`, `perspectiveId?`, `perspectiveGroupId?`), `useAmortization?`, `useRollover?` |
| `flexera` | `name`, `metric?`, `dimensions?`, `yearMonths`, `segments` (each `dimensionValues`, `budgetAmounts`, `forecastAmounts?`), `filters?` |

```json
{
  "name": "payments 2027",
  "metric": "aws.cost.amortized",
  "entries": [
    { "month": "2027-01", "amount": 1000 },
    { "month": "2027-02", "amount": 1200 }
  ]
}
```

If the vendor's answer is an error or never comes, the budget may still have been made: check there before you run it again, because a second run makes a second budget at most vendors.

**`anomaly answer <id> yes|no|expected [--json]`** tells CloudHealth whether a cost anomaly was expected. In its words, `yes` is "the anomaly was expected", `no` "this was an unexpected anomaly", and `expected` "no, this was an expected anomaly". The id is the one `cloudhealth_cost_anomaly_list` gives. The prompt shows the anomaly and the answers given so far. CloudHealth has no way to take an answer back.

Both need an interactive terminal, take no `--yes` and no scripted consent, and are refused over LAN and on a demo gateway. Exit codes: 0 when it was done, 1 when it was not, 2 for a usage error, a bad file or no terminal.

## `nimbus cost products` and `nimbus cost internal`

Cost per product (with its parts: the service and provider, and the env), and the internal cost (CI and the dev and test environments), computed from the local cost lines (`nimbus cost import`), the indexed Vantage rows for a provider with no raw lines, and your `[[cost.rule]]` allocation rules. Local index only: **no network call, no model, no egress row**.

```bash
nimbus cost products
nimbus cost products --period month --csv > november.csv
nimbus cost internal --period week
nimbus cost products --allocation cluster
```

| Flag | Description |
|---|---|
| `--period <N>d\|week\|month` | `<N>d` is the last N days including today (1 to 400; default `30d`), `week` is this week from its first day (Monday, or `[time] week_start`) to today, `month` is the first of the month to today (UTC days). |
| `--allocation cluster` | (`products` only) Kubecost and OpenCost allocations, as their own view: they re-describe the cluster machines a cloud bill already holds, so they are never added to cloud totals. With no allocation in the period it exits 1 (the CSV still prints its header, `currency,service,dimension,name,amount`). Stated bound: rows synced under an older series scope are not dropped, so after a cluster is relabelled (`<service>.cluster` changed) the overlapping days can show the same namespace spend twice until the old rows age out of retention. |
| `--json` | Print the view object (`range`, `byCurrency`, `freshness`, `empty`, `excludedSources`, `notes`, `configError`). |
| `--csv` | One row per currency and group. Header `currency,product,env,service,provider,amount,unassigned_reason` (`internal`: `currency,env,product,service,provider,amount,unassigned_reason`); unassigned rows have an empty product (or env) and the reason. A text cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return is prefixed with `'`, so a spreadsheet never runs it as a formula. Stdout holds only the header and the rows; the source freshness, the excluded sources and the notes that the text and `--json` outputs carry are written to stderr, in the text output's wording. |

**Allocation.** Each line goes to the first `[[cost.rule]]` whose every given match key matches (see the `[cost]` keys under Configuration). A line no rule matches, a rule that sets no product (or, for `internal`, no env), and a rule whose substituted value is not a safe name (letters, digits and `. _ : / @ + -`, 1 to 64 characters, no `..`, not starting with `/` or `@`) land in **unassigned**, with the reason and the amount per reason. Rules are applied when you read, so editing one re-applies it to the past at once. `internal` shows only lines whose env is in `[cost] internal_envs` (default `ci, dev, test, staging`); lines of other envs are one "other envs" line.

**Currencies, freshness and sources.** Amounts are grouped by currency and never added across currencies: two currencies give two totals and no grand total. Each source shows its newest day; days from two days before today through today are marked provisional (a provider may still restate them), so a source whose newest day is older than that has no provisional days. When raw lines exist for a provider (a cloud billing sync, a FOCUS import), the cost platforms' lines for it (Vantage, CloudHealth, and from S5a-4b Flexera One) are excluded and the output says so; with only platforms present, the first in that order is kept and each other is named (`another cost platform (vantage) already reports this provider`), so one bill is never counted twice. `[cost] authoritative = { aws = "vantage" }` picks the source per provider instead. On a day where Vantage rows come from two report configurations (an older `group_by`), only the newest synced one is used and a note counts those days. **"No cost data imported"** (exit 1) means nothing is stored at all; a period with no lines prints `0.00` in each currency seen before (exit 0). A refused `[cost]` config allocates nothing and exits 1, naming the error. The IPC methods are `cost.products` and `cost.internal`; they serve only a connection that declared the `cli`, `ui` or `editor` kind, are LAN-forbidden (the whole `cost` namespace) and are not on the desktop allowlist yet.

## `nimbus cost why` and `nimbus cost rules check`

`nimbus cost why <product|service>` compares the cost of a product (or of a service a `[[cost.rule]]` sets) in the period with the same number of days immediately before it, per currency, and shows the spike day (the day furthest above the previous period's daily mean; the earliest on a tie), the parts that moved most (at most 10, the rest counted) and, for up to three of the target's services (those whose net cost rose most come first, ranked within each currency and never across currencies; then the others), the deploys in the period with their CI run id and the pull request each shipped (the one merged as the deployed commit, on GitHub only), and the service's owners from the ownership graph. Deploys on the spike day, the day before or the day after are listed first and marked `near the spike`. `nimbus cost rules check` shows how your rules allocate the period: the unassigned share per currency, what each rule matched (and how many of its matches produced a refused value), the rules that matched nothing, and the largest groups of unassigned lines (provider, service, sub-account and tag keys) with their reason, so the next rule to write is visible. Both read the local index only: no network call, no model, no egress row. Both periods are read together, so one source rule (`[cost] authoritative`, or raw lines over Vantage) applies to both: a switch of source is never reported as a change. Each currency also states the cost no rule assigned in each period, and says when either period has days with no data (`has data on N of M days ...: the comparison covers partial periods`), since a missing day counts as 0. `rules check` ends with each source's freshness.

```bash
nimbus cost why checkout
nimbus cost why payment-service --period 30d --json
nimbus cost rules check --period month
```

| Flag | Description |
|---|---|
| `--period <N>d\|week\|month` | As for `nimbus cost products`; the default is `14d` for `why` and `30d` for `rules check`. The previous period of `why` has the same number of days. |
| `--json` | Print the result object (`why`: `empty`, `target`, `range`, `previous`, `byCurrency`, `services`, `coverage`, `unassigned`, `context`, `freshness`, `excludedSources`, `notes`, `provisionalFrom`; `rules check`: `empty`, `configError`, `byCurrency`, `rules`, `unusedRules`, `topUnassigned`, `freshness`). |

**Targets.** A product name is read before a service of the same name, and the output says which it read. The name is looked up in both periods, so a cost that fell to zero is still found; an unknown name exits 1 listing the known products and services. A change from 0 reads `new` (no percent). Amounts are never added across currencies.

**BigQuery attribution (Phase 8 S4a).** When the target holds GCP BigQuery cost in the period, `cost why` adds a block after the context: `BigQuery queries in <projects> (estimated at $X/TiB on demand, not added to the totals):`, the TiB and estimated USD with the share run by dbt or Airflow, only by a user, and unattributed, then the largest keys (unattributed is named `(no user)`). The projects are those of the target's BigQuery cost lines (all `[cost.bigquery] projects` when the lines carry none). `Gap:` lines name a BigQuery project that is not in `[cost.bigquery] projects`, a listed project with no query jobs read (its BigQuery cost may be storage only, or check the region), the sync's own reason when it could not read a project (no `gcp.project_id`, a refused read, the byte cap, an unreadable month), or no `[cost.bigquery] projects` at all. `--json` carries the block as `attribution` (text lines).

**Snowflake attribution (Phase 8 S4b).** When the target holds Snowflake cost in the period (lines of provider `snowflake` or a FOCUS slug such as `snowflake-inc`, from a FOCUS import or a Vantage report grouped by `provider`; Nimbus has no Snowflake billing sync of its own), `cost why` adds: `Snowflake credits in account <account>, warehouses <list> (...):`, the credits (and, with `[cost.snowflake] credit_price_usd`, an estimate never added to the totals) with the share used by dbt, Airflow or a query tag, only by a user, and unattributed or warehouse idle, then the largest keys. `Gap:` lines say when `[cost.snowflake] warehouse` is not set, when no usage has been read yet, or the sync's own reason for the account (a refused read names the grants it needs). It is printed after the BigQuery block, in the same `attribution` lines.

**Databricks attribution (Phase 8 S4c).** When the target holds Databricks spend in the period (provider `databricks` or a FOCUS slug such as `databricks-inc`, or any cloud line whose service name contains "Databricks", such as Azure Databricks), `cost why` adds: `Databricks DBUs in <host>, workspaces <ids> (estimated at list price, not added to the totals):`, the DBUs and estimate with the share used by dbt, Airflow, a job or a notebook, only by a user, and by a SQL warehouse or unattributed, how many DBUs had no list price, then the largest keys (a key whose DBUs are only partly priced says `about $X for N of them`). With no list price at all it shows DBUs only. `Gap:` lines say when `[cost.databricks] warehouse_id` is not set, when no usage has been read yet, or the sync's own reason (a refused host is listed as `databricks`). It is printed after the Snowflake block.

**Flag changes (D8).** A service with `[ci.service.<id>] feature_flags` bindings also lists the bound flags (LaunchDarkly, Unleash, Split and Flagsmith) that changed in the period: `Flags changed: <key> (<environments>) at <ISO time>`, newest first, at most 10 with the rest counted (`--json`: `flags`, `flagsTruncated`). A flag is listed only when its own last change (`metadata.updated_at`) is in the period. Only the latest change of each flag is known (the index keeps no flag history), and the environments shown are those the flag has, since no per-environment change time is recorded; both are stated in a `Gap:` line. A bound flag with no recorded change time is counted in a `Gap:` line (`N bound flags have no recorded change time`), never listed. Where the time comes from: LaunchDarkly, the latest per-environment change; Split, the latest `lastUpdateTime` across at most 10 environments; Flagsmith, the latest environment feature-state `updated_at` across at most 10 environments (segment and identity overrides are not read, and the time can be when a change was authored or versioned rather than when it took effect; a Flagsmith binding says so in a `Gap:` line); Unleash, the newest change event of a flag under an `unleash:` binding (at most 200 bound flags a sync; unbound Unleash flags have no recorded time). A service with no bindings prints nothing about flags.

**What is not guessed.** Deploys are listed only for a service configured with a `[ci.service.<id>]` or `[metrics.dora.<id>]` block, by the service id the deploy recorded; a service without one, a service with no repo (so no pull request can be joined) and a service with no ownership entry (`nimbus owners --refresh` derives one for a repo root bound to the service) each print a `Gap:` line. Owners are authorship-derived (git blame), not an approval list.

**Exit codes.** `why`: 0 for a comparison; 1 for no cost data imported, an unknown target or an error. `rules check`: 0 for a check; 1 for a refused `[cost]` config, no cost data or an error. The IPC methods are `cost.why` and `cost.rulesCheck`; they serve only a connection that declared the `cli`, `ui` or `editor` kind, are LAN-forbidden (the whole `cost` namespace) and are not on the desktop allowlist.

## `nimbus cost report`

Renders a configured cost report for each of its channels exactly as it would be posted, so you can check the text, the escaping and the size before anything is scheduled. **Nothing is sent** by this command; to deliver a report, see [`nimbus cost report schedule`](#nimbus-cost-report-schedule). Read from the local index and your template files only: no network call, no model, no egress row.

```bash
nimbus cost report                              # list the [[cost.report]] definitions
nimbus cost report checkout-weekly              # the report, then each channel's body, destination and subject
nimbus cost report checkout-weekly --channel slack   # that one body, raw (for piping)
nimbus cost report checkout-weekly --csv        # the breakdown: currency,part,provider,env,amount
nimbus cost report checkout-weekly --json
```

**Periods** (in the report's `tz`, default the gateway zone): `week` is the previous full week (Monday to Sunday, or from the first day in `[time] week_start`), `month` the previous calendar month, `<N>d` the N days ending yesterday. Each is compared with the period before it of the same kind (the week before, the month before by the calendar, the N days before). Cost lines carry UTC charge days, so the zone decides which dates are in the period; a day is not re-split by hour. Provisional days (the last three days up to today, as for `nimbus cost products`) are labelled, never left out.

**Scope.** `scope` names any of `product`, `env`, `service` (the outputs of your `[[cost.rule]]` rules) and `provider`; a line counts when every given key matches. Each currency is reported on its own and never added to another; the cost no rule assigned is stated beside the total (`{unassigned}`), not inside it.

**Templates.** A channel has an inline `template` (one TOML line; write a line break as `\n`) or a `template_file`, read only from `<config dir>/cost-templates/`: a plain file name (no path, no `..`, not hidden), not a link, inside that folder after resolving links, at most 64 KiB, UTF-8, with Windows line endings read as line feeds and no other control character (the inline rule). The placeholders are a closed set: `{report_name}`, `{period_start}`, `{period_end}`, `{week_start}` (empty for a non-week report), `{total}`, `{currency}`, `{change}`, `{change_pct}` (`new` when the previous period was 0), `{top_movers}` (at most 3 per currency), `{breakdown}`, `{unassigned}`, `{unassigned_pct}`, `{freshness}`, `{command}`. With several currencies every per-currency placeholder lists them one by one, separated by a semicolon. `{{` and `}}` are literal braces. An unknown placeholder or an unbalanced brace refuses that channel when it is rendered, naming it (the config itself still loads, so one template typo does not stop the other channels or the cost views). A subject is one plain line of at most 255 characters and cannot use `{top_movers}`, `{breakdown}` or `{freshness}`.

**What a value can do.** Your template's own text is yours. Every substituted value (a service name or a tag value from a vendor export, for example) is NFKC-normalised (a full-width `＠` becomes `@` before it is handled, and compatibility characters such as `½` read in their plain form), has its control and invisible characters removed and is capped at 128 characters. For Slack, Teams and any html body, `< > & @` become `‹ › ⅋ (at)`, and in chat `* _ ~ [ ]` and the backtick become look-alikes, so a value cannot mention a channel, open a tag, form an entity, load content, form a `[label](url)` link or add emphasis (a bare URL in a value stays a URL); in html `" '` are escaped and `= ( )` become `꞊ ❨ ❩`. These stand-ins are chosen so the send door's own detectors, which decode entities and fold look-alikes before they scan, do not read them back. Plain mail text is only stripped. CSV cells are formula-guarded.

**Door checks.** The template's own text is run through the send door's broadcast-mention and remote-content detectors, and every rendered post (its destination, body and subject, as the row would receive them) through the door's full destination check: a Slack or Teams destination that is a ChatOps channel is refused, and so is any Slack or Teams post when the ChatOps policy cannot be read; then broadcast mentions, then remote content in Teams and Outlook html. A finding is shown as `the send door would refuse it` and exits 1.

**Size caps.** A body is at most 12 000 characters for Slack and Teams and 100 000 for a Gmail or Outlook draft. A longer body first shortens `{breakdown}` and then `{top_movers}`, each ending in `… and N more`; a body that still does not fit is refused, never cut.

**Exit codes.** 0 when every channel rendered with no refusal (and for the list); 1 for no cost data, an unknown report, a refused `[cost]` config, any channel error or door refusal, or an error. The IPC methods are `cost.reportList` and `cost.reportRender`; they serve only a connection that declared the `cli`, `ui` or `editor` kind, are LAN-forbidden (the whole `cost` namespace) and are not on the desktop allowlist.

## `nimbus cost report schedule`

Saves one scheduled workflow per channel of a report, named `cost-<report>-<kind>`, so the report is delivered on its schedule. Nothing is sent by this command.

```bash
nimbus cost report schedule checkout-weekly                    # every channel of the report
nimbus cost report schedule checkout-weekly --channel slack    # one channel
nimbus approve add --workflow cost-checkout-weekly-slack --step 2   # let it post without asking each time
```

**What is saved.** Step 1 is a `report` step holding the whole report: its scope, period, kind, format and the template TEXT (a `template_file` is read once, now), so a later edit of the file or the config does not change what the workflow posts until you run `schedule` again. Step 2 is the channel's write: the destination (`channel`, the Teams team and channel, the draft's `to`, and an explicit `contentType` for Teams and Outlook) is fixed in the workflow; only the body and a draft's subject come from step 1. The schedule is the report's `schedule`, or Mondays at 08:00 (`0 8 * * 1`), in the report's `tz`; a report with no `tz` is fixed to the gateway's zone at the moment you run `schedule`.

**When it runs.** Each run renders the report from the local cost index and your current `[[cost.rule]]` rules, with no model and no network, then posts it (a Gmail or Outlook channel creates a draft; nothing is sent from your mailbox). A scheduled run never asks anyone: without a standing rule for step 2 it stops before posting, records the run as waiting and shows a notification (`nimbus workflow resume <run id>` continues it, asking you; a resumed run renders the report again at that moment, so after the period has rolled over it shows the newer period). With the rule printed by `schedule` it posts with no prompt, recorded `standing_approved` in the audit log and in the egress ledger. The send door's checks still run on the final text (a ChatOps destination, a broadcast mention, remote content), and a refusal stops the post. A period with no cost line of any source (whatever `[cost] authoritative` picks) is skipped: nothing is posted, the run is recorded `skipped` with the reason, and you get a notification. A refused `[cost]` config stops the run with the error instead of posting figures with no rules applied.

**Refused channels.** Before saving, each channel is rendered once and checked by the send door. A channel the door would refuse (for example a Slack destination that is a ChatOps channel, `<!channel>` in the template, or remote content in an html body), or whose template cannot be read or rendered, is not saved, with the reason; the report's other channels are.

**Running it again** replaces each workflow in place (same id). If the content changed, the output says `replaced`: the workflow has a new content hash, so a standing rule approved for the old version no longer applies and the command prints the `nimbus approve add` line again.

**Exit codes.** 0 when every requested channel was saved; 1 when any was skipped, and for an error. The IPC method is `cost.reportSchedule`; it serves only a connection that declared the `cli` kind, is refused on a demo gateway (it has no scheduler), is LAN-forbidden (the whole `cost` namespace) and is not on the desktop allowlist. A signed workflow bundle can never carry a `report` step (`nimbus workflow import` refuses it).

## `nimbus cost carbon`

```bash
nimbus cost carbon
nimbus cost carbon --since 90d
nimbus cost carbon --since 7d --json
```

The local carbon series (Phase 8 S5a-1 to S5a-3), read from the index through `cost.carbon` (owner-only: the CLI and the desktop; nothing is fetched). `--since` is `7d`, `30d` (default) or `90d`. It prints one block per carbon source (Cloud Carbon Footprint, estimated from usage, with kWh; Climatiq, a spend-based estimate with EXIOBASE factors, no kWh), and Watershed, your imported footprint, in monthly figures for each calendar month the window overlaps, never spread to days), each with its total kgCO2e, the days (or months) with data, the split by provider and the top ten provider/service pairs; the blocks are never added together. Then each carbon source's freshness and sync gap. Carbon figures are estimates, never money, and never part of a cost view. With no carbon source set up (no CCF or Climatiq key, no Watershed import) it prints how to set each up and exits 1; otherwise it exits 0, also when the window holds no estimate. `--json` prints the reply as the gateway sent it.

## `nimbus cost carbon import`

```bash
nimbus cost carbon import ./watershed-export
nimbus cost carbon import ./watershed-export --basis market --dry-run
nimbus cost carbon import --remove watershed:0123456789abcdef
```

Imports your unzipped Watershed comprehensive footprint export (CSV) as monthly carbon figures (Phase 8 S5a-3) through `cost.carbonImport`, served only to the owner's terminal. The directory is resolved against the current directory; nothing is fetched. The footprint file and the `cloud_usage_and_spend` file are found by their headers; a `.zip` (unzip it first), a `.parquet` file or two candidate files are refused. `--basis` is `location` (default, `ghg_emissions_location_based_kgco2e`) or `market` (`ghg_emissions_market_based`). It prints the import id, the months and lines written, and how many rows were not cloud, did not join, or named a provider other than AWS, Azure or GCP. Re-importing the same export with the same basis writes nothing while the store still holds everything it wrote (an import partly replaced by a later one is applied again); `--remove <importId>` deletes one import. Exits 0 when the import ran (also unchanged or a dry run), 1 on a refusal.

## `nimbus cost import`

Imports FOCUS 1.x cost exports (the FinOps Open Cost and Usage Specification CSV that AWS Data Exports, Azure Cost Management exports and the Google Cloud billing export produce) into the local cost lines (schema V109). Local files only: **no network call, no credential**, nothing leaves the machine.

```bash
nimbus cost import ./exports/aws-2026-11.csv
nimbus cost import ./exports --dry-run
nimbus cost import ./gcp.csv --provider gcp --json
nimbus cost import --remove focus:0123456789abcdef
```

| Flag | Description |
|---|---|
| `<file\|dir>` | A `.csv` file, or a directory whose `*.csv` files are imported (not recursive), oldest modification time first so the newest export of an overlapping period stands. When any file of the directory is not yet imported, every file of it is applied again in that order (already-imported ones included), so a new older file never overrides a newer one. A link is not followed. |
| `--provider aws\|azure\|gcp` | The provider of rows whose `ProviderName` is empty. A row whose `ProviderName` names a different known provider is skipped with that reason. Without it, `ProviderName` decides (an unknown name becomes its own provider slug). |
| `--dry-run` | Parse and count what would change; nothing is written. A directory is simulated as one run, so each file is counted against the files before it: a later file that covers a day an earlier one wrote for the same billing account replaces those lines, and the replaced ones are counted as `removed` for the later file (two exports of the same account and month overlap this way; a file read alone, or exports of different accounts, report `0 removed` on an empty index). |
| `--remove <importId>` | Delete the lines of one import (`focus:<16 hex>`, printed by every import) and its entry in the import ledger, so the same file can be imported again. |
| `--json` | Print the import report on one line. |

**What a file needs.** The columns `BilledCost`, `BillingCurrency`, `ChargePeriodStart` and `ServiceName` (a file without one is refused, naming it). Read when present: `BillingAccountId`, `BillingPeriodStart`, `ChargeCategory`, `EffectiveCost`, `ProviderName` (or `ServiceProviderName`), `RegionId`, `ResourceId`, `ResourceName`, `ServiceCategory`, `SkuId`, `SubAccountId`, `SubAccountName`, `Tags` (a JSON object; at most 50 tags of at most 128 characters are kept, and every dropped tag is a warning). A UTF-8 BOM, CRLF line ends and quoted fields with commas or line breaks are accepted; the file must be valid UTF-8 and at most 512 MiB. Parquet is not read (CSV only).

**How lines are stored.** One line per day (the UTC day of `ChargePeriodStart`), billing account, billing period, sub-account, service, region, resource (or SKU), charge category, currency and tag set; hourly rows of one grain are summed, and amounts in two currencies are never one line. Nothing is folded into an "other" bucket. A row with a non-numeric cost, a bad charge date or an unknown `ChargeCategory` is skipped and listed with its CSV record number (the header is record 1; at most 20 listed, the count is exact). A `BillingPeriodStart` that is not a date is a warning, and the month of the charge day is used.

**Re-imports.** A FOCUS export is cumulative per billing period, so for each (provider, billing account, billing period) an import REPLACES every stored line on exactly the days the file contains and keeps the other days: a month-to-date file that grew from day 19 to day 20 leaves exactly 20 days. The import id is the file's content hash, and every accepted import is recorded in a local import ledger: importing a file that is already in it writes nothing and is reported `already imported` (status `unchanged`), so replaying an older export never overwrites a later restatement of the same days while that export stays in the ledger. `--remove` deletes an import's lines and its ledger entry; importing that file again afterwards is a new import and replaces the days it covers. A refusal caused by storage or I/O is retried by the `[cost.focus] dir` watcher on its next pass; a file the importer refused is retried only when its bytes change. A directory import that re-applies an already accepted file (a replay, so the newest export stands) is all or nothing: if any file in it is refused, none of it is applied, the other files say `not applied`, and the stored lines stay as they were. To apply such a file again, remove it first with `--remove <importId>`. The report gives per-file totals per currency, which equal the sum of the stored lines. The ledger keeps an entry when the retention prune (`[finops] retain_days`) deletes its lines, so a replay of a pruned export stays a no-op; `nimbus data delete` and `connector remove` delete a source's entries with its lines.

**Exit codes.** 0 when every file imported, would import (`--dry-run`) or was already imported; 1 when any file was refused or the call failed. The IPC methods are `cost.import` and `cost.importRemove`; both serve only a connection that declared the `cli` kind, refuse on the demo gateway, are LAN-forbidden (the whole `cost` namespace) and are not on the desktop allowlist.

## `[finops]`: anomalies, waste and budgets

Limits for the FinOps cost data the Vantage, OpenCost and Kubecost syncs index (`nimbus config explain finops.max_series`). A bad value falls back to that key's own default and `nimbus config explain` names it; nothing is clamped.

| Key | Default | Range |
|---|---|---|
| `[finops] max_series` | `500` | 1 to 5000: how many named series are indexed; the rest of each day is summed into one `__other__` row |
| `[finops] retain_days` | `400` | 30 to 3650: `cost_allocation` rows older than this are deleted by a daily pass; recommendations are not pruned by age |
| `[finops] anomaly_ratio` | `1.5` | 1.05 to 100 (a plain decimal): `nimbus cost anomalies` flags a day at least this many times its 7-day baseline |
| `[finops] anomaly_min_amount` | `10` | 0 to 1000000000 (a plain decimal): ... and only when it also exceeds the baseline by this much, in the series' currency |
| `[finops] notify` | `false` | `true` shows ONE local OS notice when `nimbus cost anomalies` would list a new anomaly (counts and the service id only: `2 unusual cost jumps on vantage`; never a series name or an amount). Checked every 15 minutes, never on a demo gateway, a bad value falls back to `false` |
| `[finops] notify_min_interval_minutes` | `360` | 5 to 1440: at most one such notice in this many minutes; an anomaly held back by the limit is announced after it. The memory of what was announced is in the gateway process, so a restart can announce a still-open anomaly once more |
| `[cost] internal_envs` | `["ci", "dev", "test", "staging"]` | The envs `nimbus cost internal` shows (1 to 32 names). |
| `[cost] authoritative` | `{}` | Per provider, the source the cost views use, for example `{ aws = "vantage" }`; without it, raw lines win over Vantage rows for a provider. |
| `[cost.github] orgs` | `[]` | GitHub organizations whose billing usage report is synced daily as cost lines (0 to 20 names; see [GitHub billing usage](./cost-sources.md#github-billing-usage-costgithub)). Empty: nothing is fetched. |
| `[cost.gitlab] groups` | `[]` | GitLab group full paths whose compute minutes are synced daily as cost lines (0 to 50; none inside another listed group; see [GitLab compute minutes](./cost-sources.md#gitlab-compute-minutes-costgitlab)). Empty: nothing is fetched. |
| `[cost.gitlab] rate_per_minute` | unset | Your price of one compute minute (0 to 1000). Unset: the minutes are kept unpriced and every cost view names them. A change re-prices the stored lines on the next sync. |
| `[cost.gitlab] currency` | `"USD"` | The ISO 4217 currency of the rates. |
| `[cost.gitlab] runner_rates` | `{}` | Self-managed GitLab only: a price per minute per runner description (at most 100); a job on an unlisted runner uses `rate_per_minute`. On GitLab.com it is a stated gap. |
| `[cost.bitbucket] workspaces` | `[]` | Bitbucket workspace slugs whose Pipelines minutes are synced daily as cost lines (0 to 50, lowercase; see [Bitbucket Pipelines minutes](./cost-sources.md#bitbucket-pipelines-minutes-costbitbucket)). Empty: nothing is fetched. |
| `[cost.bitbucket] rate_per_minute` | unset | Your price of one Pipelines minute (0 to 1000). Unset: the minutes are kept unpriced and every cost view names them. A change re-prices the stored lines on the next sync. |
| `[cost.bitbucket] currency` | `"USD"` | The ISO 4217 currency of the rates. |
| `[cost.bitbucket] size_rates` | `{}` | A price per minute per step size (`1x`, `2x`, `4x`, `8x`, `16x`, `24x`, `32x`); used only when a pipeline listing carries a size, which Bitbucket's documented object does not. |
| `[cost.jenkins] rate_per_minute` | unset | Your price of one Jenkins build minute (0 to 1000). Unset: the minutes are kept unpriced and every cost view names them. A change re-prices the stored lines on the next sync. The table's presence turns the sync on (see [Jenkins build minutes](./cost-sources.md#jenkins-build-minutes-costjenkins)). |
| `[cost.jenkins] currency` | `"USD"` | The ISO 4217 currency of the rates. |
| `[cost.jenkins] agent_rates` | `{}` | A price per minute per agent name (`builtOn`; `built-in` is the controller node), at most 500. Pipeline builds carry no agent and use `rate_per_minute`. There is no label rate. |
| `[cost.jenkins] agent_cost` | `{}` | Agents priced from their cloud machine's cost: `{ "<agent>" = { provider = "aws"\|"azure"\|"gcp", resource = "<glob>" } }`, at most 100, in priority order. The builds become unpriced minutes and the views split the machine's daily cost over them, with the rest as idle (see [Jenkins build minutes](./cost-sources.md#jenkins-build-minutes-costjenkins)). |
| `[cost.focus] dir` | unset | An absolute path. A minute after boot and then once a day the gateway imports its new or changed `*.csv` FOCUS exports (never on a demo gateway; a link is not followed). |
| `[[cost.report]]` | none | A cost report (`nimbus cost report`): `name` (lowercase letters, digits and `-`), `scope = { product, env, service, provider }` (at least one), `period` (`week`, `month` or `<N>d`, 1 to 400), optional `schedule` (a cron line as for workflows, numeric days: `0 8 * * 1` is Monday 08:00) and `tz` (an IANA zone). At most 50. As for every array block, the highest layer with reports supplies all of them. |
| `[[cost.report.channel]]` | none | One channel of a report, its own array (so a role pack's reports, such as the `finops` pack's `prod-weekly`, can take your channels; a pack can never set one): `report` (a report name), `kind` (`slack`, `teams`, `gmail`, `outlook`; one of each per report), `to` (Slack channel id; Teams `{ team, channel }`; 1 to 50 email addresses, or one as a string), `format` (Slack `text`/`markdown`; Teams `text`/`markdown`/`html`; Gmail `text`; Outlook `text`/`html`), optional `breakdown = "csv"`, exactly one of `template` and `template_file` (in `cost-templates/`), and for Gmail and Outlook a required one-line `subject`. At most 200. A bad report or channel refuses only the reports (`nimbus cost report` names the problem); your `[[cost.rule]]` rules and every cost view keep working. |
| `[[cost.rule]]` | none | Ordered allocation rules, first match wins: `match = { … }` with any of `source`, `provider`, `sub_account` (id or name), `service`, `region`, `resource` (id or name), `repo`, `workflow` (globs with `*` and `?`, case-insensitive) and `tag = { key = "glob" }`; `set = { product, env, service }`, each a literal or a literal with one placeholder `{tag.<key>}`, `{repo}` or `{sub_account}`. Each key on one line. As for every array block, the highest layer with rules supplies all of them, so a role pack's rules apply until you write your own. An unknown key or placeholder refuses the whole cost config (the views say so) rather than dropping a rule. |

The data comes from `vantage.api_token` (set with `nimbus vault set vantage.api_token`; every 6 hours the sync reads 45 days on the first run, then from three days before the last success). `vantage.group_by` is a comma-separated grouping (default `provider,service,account_id`); a `tag:<key>` entry (for example `provider,service,tag:team`) makes each tag value its own series, with cost that lacks the tag as `__untagged__` (verified against one live account's reply). Name the tag keys here: a saved report's own tag groupings are read as a single `tag` value. `vantage.cost_report_token` is optional: without it the connector (0.17.3 and later) asks for all costs with the filter `()`. `nimbus connector auth vantage` prints the keys.

**OpenCost and Kubecost** (owner ruling OR-S4-FINOPS, 2026-11-23). The data comes from your own cluster service: `nimbus vault set opencost.url http://opencost.opencost.svc:9003` (or `kubecost.url`, default port 9090; reach it with a port-forward or an ingress, Nimbus never starts one). `<service>.token` (optional) is sent as a bearer token, and the connector refuses it over plain `http` unless the host is loopback; `<service>.cluster` (optional) labels the series so a second cluster stays apart; `<service>.aggregate` (optional) is `namespace` (default) or `controller`. Every 6 hours the sync reads the Allocation API (`GET /allocation` for OpenCost, `GET /model/allocation` for Kubecost) for 45 days on the first run, then from three days before the last success, one row per namespace (or controller) per UTC day (`opencost:cost_allocation`, `kubecost:cost_allocation`), through the same roll-up as Vantage (`[finops] max_series`, `[finops] retain_days`, the last three days provisional). The total cost is the API's `totalCost` (CPU, RAM, GPU, volumes, network, load balancers, shared and external cost); idle cost is not requested. The rows carry no currency, since neither API reports one, and are never embedded. The one host and port you stored is the only network the connector is granted, and how far that is enforced depends on the sandbox's posture here (`nimbus doctor`, `sandbox.platform_capabilities.network` in `nimbus diag --json`): on Linux with the sandbox helper found and working the connector reaches only that host and port; on Linux with no helper (the documented fallback) and on Windows the network is all or nothing, so the connector can reach any host; on macOS only the port is limited, so it can reach any host on that port. Where the host is not enforced, the optional `<service>.token` could be sent to any host the connector can reach. A helper that is set but missing or fails its check refuses the spawn rather than falling back. On Windows a sandboxed connector also cannot reach a service on this machine (a loopback port-forward), so expose it on a cluster-reachable address. `nimbus cost anomalies --service opencost` and `--service kubecost` read the same series. The Allocation reply shapes were written from the projects' documentation and are not verified against a running instance.
