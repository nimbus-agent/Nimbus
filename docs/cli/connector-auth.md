# Signing in to services

Connect a service with your browser or a token, or let Nimbus find the credentials you already have. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

## `nimbus connector auth <service>`

Authenticate a service and store credentials in the OS keystore. Never stores credentials to disk or logs. `nimbus connector auth <service> --help` prints what the service needs: the steps to create the OAuth app for a sign-in in your browser, or the flags and environment variables.

A successful sign-in also starts again the connectors that were waiting for that credential: one that stopped after repeated failures, is backing off, lost its sign-in or was never set up (a paused one stays paused, and a rate limit still in force is waited out). The command names them in a `Syncing again: <services>` line. `nimbus vault set` of a connector's key does the same once you approve the write, without the line; a key of `aws`, for example, also restarts Athena and the AWS cost connector.

The canonical per-connector credential keys live in `CONNECTOR_VAULT_SECRET_KEYS` (`packages/gateway/src/connectors/connector-secrets-manifest.ts`); the list below is grouped by domain.

**Gmail and `gmail.modify` (Phase 10 SA2, 2026-11-11).** `nimbus connector auth gmail` now also requests `https://www.googleapis.com/auth/gmail.modify`, which the Gmail thread-archive write (`gmail_thread_archive`, connectors 0.12.0) needs. An existing Gmail connection keeps working unchanged: a token refresh asks for no new scope, and the connector does not list the archive tool while the scope is missing (the gateway passes the stored scopes to the Gmail connector; the only other Google connector given scopes is Google Calendar, and it gets its own credential's, see below). Run `nimbus connector auth gmail` again only if you want the archive; `nimbus connector writes status` and the `enable` prompt say the row needs it until you do.

**What Gmail reads.** The first sync takes in the mail of the last 30 days, sent and archived mail included; after that Nimbus follows every change. Spam and mail in the bin are not indexed: a mail that you bin leaves the index, and comes back when you restore it.

**Google Calendar and `calendar` (connectors 0.20.0, 2026-11-27).** `nimbus connector auth google_calendar` now also requests `https://www.googleapis.com/auth/calendar`, which the event writes (`gcal_event_create`, `gcal_event_update`, `gcal_event_delete`) need. An existing Google Calendar connection keeps syncing unchanged: a token refresh asks for no new scope, and the connector does not list the writes while the scope is missing. The gateway passes the scopes of Google Calendar's own credential (`google_calendar.oauth`) to the Calendar connector, never those of the shared Google key, so connecting Gmail or Drive never unlocks them; the consent is saved to `google_calendar.oauth` only and never written to the shared Google key, so the other Google connectors never receive a calendar token. Your own Google OAuth client's consent screen must list `calendar` as well as `calendar.readonly`. Run `nimbus connector auth google_calendar` again only if you want the writes; `nimbus connector writes status` and the `enable` prompt say they need it until you do.

**Outlook and `Mail.ReadWrite` (2026-11-05).** `nimbus connector auth outlook` now also requests `Mail.ReadWrite`, which the Outlook draft-create write (`outlook_draft_create`, connectors 0.4.0) needs. An existing Outlook connection keeps working unchanged: a token refresh asks for no new scope, and the connector simply does not register the draft tool while the scope is missing. Run `nimbus connector auth outlook` again only if you want draft create. An enterprise (work or school) tenant may require an administrator to consent to `Mail.ReadWrite` before that re-authorisation succeeds.

**What Outlook and Teams read.** Outlook indexes the calendar and the mail in three folders: the inbox, Sent and Archive. Mail in Junk, Deleted, Drafts and the folders you made yourself is not indexed, and a mail that you move there leaves the index. Mail is found by its subject and text, not by whom it was sent to. If Sent or Archive cannot be read in one sync, the rest goes on, the sync says so, and the folder is read again later. Teams needs a work or school account: Microsoft does not offer it to personal accounts (outlook.com, hotmail). When Microsoft gives a sign-in none of the permissions a connector needs, `nimbus connector auth` says so, saves nothing and keeps an earlier sign-in.

```bash
# Cloud storage / mail / calendar (OAuth PKCE — opens browser)
nimbus connector auth google_drive
nimbus connector auth gmail
nimbus connector auth google_calendar   # its own consent: calendar.readonly and calendar
nimbus connector auth onedrive
nimbus connector auth outlook
nimbus connector auth teams

# Source control / project tracking / knowledge
nimbus connector auth github         # PAT prompt — stored in OS keystore; --api-base <url> = one GitHub Enterprise Server (below)
nimbus connector auth gitlab         # PAT; --api-base <url> = a self-hosted instance, https only (http only to localhost, 127.0.0.1 or ::1)
nimbus connector auth bitbucket      # --username <Atlassian email> --token <Atlassian API token>; app passwords stopped working on 2026-07-28
nimbus connector auth linear         # API key
nimbus connector auth monday         # personal API token (--token, or env NIMBUS_MONDAY_API_TOKEN); see below
nimbus connector auth azure_devops   # --org <name or address> --token <personal access token> (or env NIMBUS_AZURE_DEVOPS_ORG, NIMBUS_AZURE_DEVOPS_TOKEN); tickets, pull requests and builds; see below
nimbus connector auth jira           # API token + email + base URL; --cloud-id <uuid> (or env NIMBUS_JIRA_CLOUD_ID; vault key jira.cloud_id) = the Atlassian cloud id the alert tools need (optional on *.atlassian.net, found at https://<site>.atlassian.net/_edge/tenant_info; required for Data Center or a proxied site); re-running auth without the flag keeps a stored id while the site URL is unchanged, and deletes it when the site changes (a stored id belongs to its site), or on `connector remove jira`. A set `NIMBUS_JIRA_CLOUD_ID` counts as a given id, so unset it when you change sites without a new one; re-auth always needs the API token, e-mail and base URL again (flags or their env vars), since the CLI does not reuse the stored ones; every successful Jira auth restarts the Jira connector
nimbus connector auth confluence     # API token + email + base URL
nimbus connector auth notion         # OAuth
nimbus connector auth slack          # OAuth
nimbus connector auth discord        # bot token (opt-in)

# CI/CD
nimbus connector auth jenkins        # base URL + username + API token
nimbus connector auth circleci       # API token
# github_actions reuses the github credential above (there is no gitlab_ci service: GitLab CI data
# comes from the gitlab connector, authenticated above)

# Cloud platforms / infrastructure
nimbus connector auth aws            # --aws-profile <name>, or --aws-access-key <id> --aws-secret-key <key> with --aws-region <region> or --aws-profile <name>
nimbus connector auth azure          # --azure-tenant-id <id> --azure-client-id <id> --azure-client-secret <secret>
nimbus connector auth gcp            # --gcp-credentials-json <path> [--gcp-project-id <id>]; without a project id, the project the key file names; refused when it names none
nimbus connector auth kubernetes     # --kubeconfig <path> [--context <name>]
nimbus connector auth iac            # IaC CLIs (enable flag)

# Observability / incident
nimbus connector auth pagerduty      # API token; --username <email> (or env NIMBUS_PAGERDUTY_FROM_EMAIL) = a PagerDuty user's e-mail, the From header of incident writes
nimbus connector auth grafana        # URL + API token
nimbus connector auth prometheus     # --api-base <url> [--token <token> | --username <user> --password <password>] [--alertmanager-url <url> [--alertmanager-token <token> | --alertmanager-username <user> --alertmanager-password <password>]] [--allow-http]; read-only alerts, and which of them are muted (Alertmanager); or env NIMBUS_PROMETHEUS_{URL,TOKEN,USERNAME,PASSWORD} and NIMBUS_ALERTMANAGER_{URL,TOKEN,USERNAME,PASSWORD}; plain http only without a token or password, and only after a yes; signing in again replaces all of it; Vault keys prometheus.*
nimbus connector auth statsig        # --token <console_api_key> (or NIMBUS_STATSIG_API_KEY); read-only gates, configs and experiments; Vault key statsig.api_key
nimbus connector auth cloudhealth    # --token <api_key> (or NIMBUS_CLOUDHEALTH_API_KEY); probed against /olap_reports first; a daily sync of CloudHealth's AWS cost report (per account and service, USD) into the cost lines, and the live tools and approval-gated budget and anomaly-feedback writes of the connector (acting as the key's user); Vault key cloudhealth.api_key
nimbus connector auth flexera        # --token <refresh_token> --org-id <id> [--region us|eu|au] (or NIMBUS_FLEXERA_REFRESH_TOKEN); probed (token exchange, then the org's currency) first; a daily sync of Flexera One's cost data per provider, account and service, in the org's currency, and the live tools and approval-gated budget and recommendation writes of the connector (each needs its Flexera One role); Vault keys flexera.refresh_token, flexera.org_id, flexera.region (re-running without --region sets it back to us)
nimbus connector auth cloud_carbon_footprint # --api-base <url> (or NIMBUS_CCF_URL); your self-hosted Cloud Carbon Footprint API, https or http only to this machine; probed (GET /api/regions/emissions-factors must answer a JSON list) before it is stored; a daily sync of its kgCO2e and kWh estimates, shown by `nimbus cost carbon` and never in a cost view
nimbus connector auth climatiq       # --token <api_key> (or NIMBUS_CLIMATIQ_API_KEY); checked with a free factor search (GET /data/v1/search), never a billed estimate; a daily sync of spend-based carbon estimates for your own closed months ([cost.climatiq] activity_id, region, max_items), shown by `nimbus cost carbon` and never in a cost view
nimbus connector auth snowflake      # --account <id> --user <name> --private-key-file <rsa_key.p8>; Snowflake usage attribution only (Phase 8 S4b): checked with SELECT CURRENT_USER() before storing; unencrypted RSA key; Vault keys snowflake.account, snowflake.user, snowflake.private_key
nimbus connector auth backstage      # --api-base <url> --token <token> (or NIMBUS_BACKSTAGE_URL / NIMBUS_BACKSTAGE_TOKEN); read-only catalog, https, or http only to `localhost`, `127.0.0.1` or `[::1]`; Vault keys backstage.base_url, backstage.token
nimbus connector auth sentry         # auth token + org slug + URL
nimbus connector auth newrelic       # API key + account id
nimbus connector auth datadog        # API key + app key + site

# Recruiting / CRM (OAuth where noted — opens browser)
nimbus connector auth hubspot        # OAuth 3-legged
nimbus connector auth salesforce     # OAuth 3-legged + PKCE — per-tenant instance_url

# Design / whiteboard (OAuth 3-legged — opens browser)
nimbus connector auth miro           # OAuth
nimbus connector auth canva          # OAuth + PKCE (Basic-header secret)
nimbus connector auth figma          # OAuth (+ non-secret team id)

# Meetings
nimbus connector auth zoom           # OAuth 3-legged PKCE — opens browser
```

**monday.com** is new. Reading was checked against one small real account (one board, three items, 2026-12-26); writing has not been. Nimbus reads it, and writes only what you approve (**Writing to monday.com**, below). A personal API token can do everything its user can, so sign in with a user whose access you accept. Signing in asks monday once who the token belongs to and stores `monday.api_token`, `monday.user_id` and `monday.base_url` together; signing in as another user or account starts the sync over. The sync indexes boards, items and subitems (long text columns, the latest five comments, status, owner and due date; no other column's content), going back 30 days at first.

monday.com limits API calls per account and per day (200 on the free plan, 1000 on Basic and Standard, 10000 on Pro, 25000 on Enterprise), shared by everyone in the company. Its syncs use at most a fifth of the limit a day, are spread over the day, and stop when the whole account has used 90 percent, counting Nimbus's own calls since it last asked. A write you approve is still sent after that, and counts towards the day. When monday does not tell the account's limit and use, there is no 90 percent stop: Nimbus takes the limit as 1000, and once monday refuses a call for the day it waits until midnight UTC and takes the limit as 200. `nimbus connector status monday` shows the calls used today, the budget, the next sync, and the boards where a column was not found. Archived and deleted items stay in the index.

**Your monday.com work.** After each sync Nimbus lists your open items (at most 1,000, soonest due first) for the morning briefing, deadline notices and the on-call handoff. An item assigned to your team and not to you is not listed. Once a UTC day it also asks monday.com which items are assigned to you, so an old open item is listed and an archived one leaves the list. That question is skipped when it does not fit what a run may spend; after `sync --full`, and until the next answer, an archived item can show. `POST /v1/items/fetch` opens one item from its `https://<account>.monday.com/boards/<board>/pulses/<item>` address on your own account: one call from the day's budget, `rate_limited` once it is used. A pull request whose title or first 512 characters name that address links to the item, never a bare number; earlier pull requests are linked by `nimbus index regraph`. `nimbus decisions --service` does not find monday.com items.

**Writing to monday.com.** Five writes: create an item, comment on one, replace a name, text, long text or date column, set a status and assign people (assigning replaces everyone). Each is a Wave 2 connector write, as Jira's and Linear's are: the same doors (your own workflows, and the model and an outside agent once you enabled Wave 2 for each and approved the tool by name), and an approval before anything is sent. The prompt shows the item as it is now, with the board and column by name (for a create, the board and group). A replaced column is read again after your answer: if it is not what the prompt showed, or cannot be read, nothing is sent. A create or a comment is never resent after a lost reply; the error then says it may have been applied. monday.com can accept a write to a cell rolled up from subitems and change nothing, so a column write whose reply does not show the new value is reported as a failure with `confirmed: false`. A comment is HTML, and one the model or an agent wrote may not load anything from outside. A write's calls are added to the day's count (one to show the item and one to check it again, two for a column change, one for a create or comment) and an approved write is never refused because the budget is used. A retry inside the connector is not counted, nor is a monday.com tool the model or `nimbus connector call` runs outside these writes.

```toml
[monday]
daily_calls = 100              # instead of a fifth of the account's limit; may be more than that

[monday.boards."1234567890"]   # a board's id
status = "status_1"            # column ids, or "none"
owner = "people"
due = "none"
```

The status column is the one titled "Status", else the first with a label marked done, else the first. The owner column is a people column titled Owner, Assignee, Assigned to or Person, else the only one. The due date is a date column whose title contains "due" or "deadline", else the end of the only timeline column.

**Azure DevOps** (2026-12-30): the tickets, pull requests and builds of one organization on `dev.azure.com`. Make a personal access token for that one organization, with the rights Work Items (Read) and Project and Team (Read), and also Code (Read) for pull requests and Build (Read) for builds, at `https://dev.azure.com/<organization>/_usersSettings/tokens`; tokens for all organizations end on 2027-01-27. Signing in asks Azure DevOps who the token belongs to and which of the rights it has, then stores `azure_devops.org`, `azure_devops.user_id` and `azure_devops.token` together; another organization or user starts the reading over. Every project the token can see is read, unless `[azure_devops] projects = ["…"]` in `nimbus.toml` lists some (at most 200); a list with a mistake reads nothing and removes nothing until it is corrected. The first sync reads the last 30 days (builds: 7 days) and every open ticket assigned to you, at most 200 in each project. `nimbus connector status azure_devops` shows the organization, the number of projects, and the names under `projectsNotAllowed`, `projectsFailed` and `projectsNotFound`, and the same for pull requests and builds under `pullRequests` and `builds`. Without Code (Read) or Build (Read) the sign-in succeeds and says what could not be read; at most 1,000 open pull requests and 100 running builds in each project are. `POST /v1/items/fetch` opens one ticket, pull request or build by its address in your organization. A pull request whose title or first 512 characters say `AB#<number>` links to the ticket (its address alone does not); earlier pull requests are linked by `nimbus index regraph`. Checked with a real token in one small organization (2026-12-30).

**Writing to Azure DevOps.** Five writes: create a ticket, comment on one, replace its title or description (for a bug, its repro steps), set its state, assign it to one person or to nobody. They need the right Work Items (Read & write) in place of Work Items (Read); a token without it is refused by Azure DevOps and nothing is changed. Each is a Wave 2 connector write, as Jira's and Linear's are: the same doors (your own workflows, and the model and an outside agent once you enabled Wave 2 for each and approved the tool by name), and an approval before anything is sent. The prompt shows the ticket as it is now, and the project. A change of a ticket is sent only for the version the prompt showed; when the ticket changed meanwhile, or cannot be read, nothing is sent. A comment is not tied to a version: when the ticket cannot be read, the prompt says so and leaves the decision to you. A create or a comment is never resent after a lost reply; the error then says it may have been applied. A person is given by sign-in address, and the model or an agent may name only one Nimbus knows from Azure DevOps. With a list under `[azure_devops]`, only those projects can be written to, and none while that section has a mistake.

**GitHub Enterprise Server.** `nimbus connector auth github --token <pat> --api-base https://ghe.example.com` connects the GitHub connector (and GitHub Actions, which shares its credential) to one self-hosted instance, stored as the Vault key `github.api_base`. The value is checked before anything is sent or stored, and the same checks apply to a base typed here and to one adopted from `gh`: it must be `https` (a plain-`http` instance is refused), carry no user, password, query or fragment, have no path other than empty or `/api/v3` (the stored form is always `https://<host>[:port]/api/v3`), and name a host that is not `github.com` or `api.github.com`, not a `*.ghe.com` host (GHE.com with data residency has a separate API host and is **not supported**), not an IPv6 literal, and not a loopback (`localhost` and `*.localhost`, `127.0.0.0/8`), unspecified (`0.0.0.0/8`) or link-local (`169.254.0.0/16`) address. Private addresses (RFC 1918) are allowed, since a corporate appliance behind a VPN is the main use. A literal check cannot stop DNS rebinding (a public name that resolves to a loopback address); the token only ever goes to the host you typed, and the connector's sandbox grants network to that host alone (plus the github.com hosts, which the connector never sends the instance's token to). **One instance at a time:** a gateway talks to github.com OR to one Enterprise Server, never both, so connecting one stops syncing the other. Re-running `connector auth github` without `--api-base` returns to github.com, and any change of instance clears the GitHub and GitHub Actions sync cursors (it never deletes what is already indexed: those items stay until you run `nimbus connector remove github`). A successful `connector auth github` also restarts the running GitHub connector process, so a changed token or instance takes effect at once and a model write offered before the change asks again. Every request the gateway makes with the token follows only same-origin redirects (at most three); a redirect to another host or to `http` is refused. The egress ledger records a call as `github` whether it goes to github.com or to the Enterprise Server; `nimbus connector status github` names the instance, and the consent prompt of a GitHub write names it as an `Instance:` line.

**Credential reuse — no separate `connector auth` needed.** `github_actions` reuses the `github` credential (there is no `gitlab_ci` service — GitLab CI data comes from the `gitlab` connector, which you authenticate directly), and so does `github_security`, GitHub's own security alerts, when the token [has the right to read them](../../packages/docs/src/content/docs/connectors/github.mdx); `google_meet` rides the `google` OAuth; `guardduty`, the threats Amazon GuardDuty found, and `securityhub`, the findings of AWS Security Hub, reuse `aws` once [`[aws_security]`](./security.md#aws-security-services-aws_security) switches them on; and the metadata-only **BigQuery / Athena / CloudWatch / SageMaker / Cloud Logging / Vertex AI** connectors reuse your `aws` / `gcp` credentials. Authenticate the underlying provider and these light up automatically.

**Connectors set up with `nimbus vault set`, not `connector auth`.** The services below have no `connector auth` flow. Running `nimbus connector auth <service>` for one of them refuses and prints the exact `nimbus vault set` commands for that service. Store each setting with `nimbus vault set <key>`, which prompts for the value; every write asks for your approval. Set the keys your setup uses: optional ones, such as a self-hosted base URL or a team id, can be left out. The table comes from `CONNECTOR_VAULT_SECRET_KEYS`; if it ever disagrees with what the refusal prints, the refusal is current.

| Service | Vault keys |
| --- | --- |
| `snyk` | `snyk.token` |
| `bitrise` | `bitrise.token` |
| `codemagic` | `codemagic.token` |
| `testflight` | `testflight.issuer_id`, `testflight.key_id`, `testflight.private_key` |
| `firebase` | `firebase.service_account_json`, `firebase.app_ids` |
| `sonarqube` | `sonarqube.token`, `sonarqube.url`, `sonarqube.organization` |
| `semgrep` | `semgrep.token`, `semgrep.deployment_slug` |
| `wiz` | `wiz.client_id`, `wiz.client_secret`, `wiz.api_url`, `wiz.auth_url` |
| `launchdarkly` | `launchdarkly.token`, `launchdarkly.base_url`, `launchdarkly.project_key` |
| `flagsmith` | `flagsmith.token`, `flagsmith.api_base` |
| `argocd` | `argocd.url`, `argocd.token` |
| `flux` | `flux.api_url`, `flux.token` |
| `dbt` | `dbt.token`, `dbt.api_base`, `dbt.account_id` |
| `metabase` | `metabase.url`, `metabase.api_key` |
| `superset` | `superset.url`, `superset.username`, `superset.password` |
| `databricks` | `databricks.host`, `databricks.token` |
| `mlflow` | `mlflow.host`, `mlflow.token` |
| `openai_billing` | `openai_billing.admin_key` (an OpenAI organization admin key; see [OpenAI and Anthropic costs](./cost-sources.md#openai-and-anthropic-costs-openai_billing-anthropic_billing)) |
| `anthropic_billing` | `anthropic_billing.admin_key` (an Anthropic Admin API key of a Claude Console organization) |
| `vantage` | `vantage.api_token` (required; a Read-scope token is enough for the sync and the reads, and the budget writes need the Write scope), `vantage.cost_report_token`, `vantage.workspace_token`, `vantage.group_by` (optional; see `[finops]`) |
| `opencost` | `opencost.url` (required), `opencost.token`, `opencost.cluster`, `opencost.aggregate` (optional; see `[finops]`) |
| `kubecost` | `kubecost.url` (required), `kubecost.token`, `kubecost.cluster`, `kubecost.aggregate` (optional; see `[finops]`) |
| `cloudzero` | `cloudzero.api_key` (required; give the key only the scopes of the tools you use), `cloudzero.test_key` (optional: runs the view, budget and insight requests in CloudZero's test mode) |
| `vercel` | `vercel.token`, `vercel.team_id` |
| `netlify` | `netlify.token` |
| `stripe` | `stripe.api_key` |
| `mercury` | `mercury.token` |
| `readwise` | `readwise.token` |
| `raindrop` | `raindrop.token` |
| `intercom` | `intercom.token` |
| `zendesk` | `zendesk.url`, `zendesk.email`, `zendesk.api_token` |
| `lever` | `lever.api_key` |
| `greenhouse` | `greenhouse.api_key` |
| `pipedrive` | `pipedrive.token` |
| `stackoverflow` | `stackoverflow.token`, `stackoverflow.team` |
| `zotero` | `zotero.api_key`, `zotero.library` |
| `dependencytrack` | `dependencytrack.base_url`, `dependencytrack.api_key` |
| `airflow` | `airflow.base_url`, `airflow.username`, `airflow.password` |
| `prefect` | `prefect.api_url`, `prefect.api_key` |
| `dagster` | `dagster.base_url`, `dagster.api_token` |
| `ramp` | `ramp.client_id`, `ramp.client_secret` |
| `elasticsearch` | `elasticsearch.url`, `elasticsearch.api_key` |
| `great_expectations` | `great_expectations.results_dir` |
| `imap` | `imap.host`, `imap.port`, `imap.username`, `imap.password`, `imap.mailbox`, `imap.smtp_host`, `imap.smtp_port`, `imap.smtp_username`, `imap.smtp_password` |
| `fastmail` | `fastmail.api_token`, `fastmail.base_url` |
| `protonmail` | `protonmail.username`, `protonmail.password`, `protonmail.imap_host`, `protonmail.imap_port`, `protonmail.mailbox`, `protonmail.smtp_host`, `protonmail.smtp_port`, `protonmail.smtp_username`, `protonmail.smtp_password` |
| `localdb` | `localdb.scripts_dir` |
| `storybook` | `storybook.dir` |
| `dataprofile` | `dataprofile.dir` |
| `snowflake` | `snowflake.account`, `snowflake.oauth_token`, `snowflake.key_pair_jwt` |
| `tableau` | `tableau.url`, `tableau.pat_name`, `tableau.pat_secret` |
| `looker` | `looker.base_url`, `looker.client_id`, `looker.client_secret` |
| `powerbi` | `powerbi.tenant_id`, `powerbi.client_id`, `powerbi.client_secret` |
| `montecarlo` | `montecarlo.api_id`, `montecarlo.api_token` |
| `bigeye` | `bigeye.base_url`, `bigeye.api_key` |
| `apple` | `apple.icloud_email`, `apple.icloud_app_password`, `apple.mailbox`, `apple.cal_window_past_days`, `apple.cal_window_future_days`, `apple.cal_max_instances`, `apple.cal_include_calendars`, `apple.cal_exclude_calendars` |

**Output — the command reports only what it actually checked.** For a handful of PAT-based connectors (`github`, `gitlab`, `bitbucket`, `jira`, `jenkins`) the gateway makes one cheap identity-endpoint call before returning; every OAuth connector is confirmed by construction — a completed PKCE browser consent + token exchange IS the provider confirming the credential. So the outcome is one of:

- `Verified: <service>` — the provider confirmed the credential: a 2xx from the identity check (PAT connectors), or a completed OAuth token exchange (OAuth connectors).
- `Stored: <service> (NOT verified — the provider did not confirm it)`, plus a follow-up line suggesting a retry — the credential was stored but the check got a non-401 failure (403, 429, 5xx, 404, or a transport failure); those causes are not distinguished. It may still be valid.
- `Stored: <service> (not verified)` — no probe is registered for that service (the remaining PAT connectors); the credential was stored as given and nothing was checked.

A credential the provider actively **rejects** (HTTP 401) is never stored: `nimbus connector auth` throws and exits with status `1` (a user-actionable precondition — fix the token and retry). Any other failure to store — including the gateway being unreachable — also exits with status `1`; `connector auth` has only one error path (an unhandled `Error` reaching the CLI's top-level catch-all), so there is no separate "operational failure" exit code here. All three outcomes above — verified, unverified, and unprobed — exit `0`: the credential was stored, which is what the command was asked to do.

### Zoom OAuth setup

Zoom uses 3-legged OAuth (PKCE + Basic-header client-secret). Before running `nimbus connector auth zoom`, create a Zoom app and export the client credentials:

1. Go to [marketplace.zoom.us](https://marketplace.zoom.us) → **Develop** → **Build App** → **General app** (User-managed, PKCE).
2. Add scopes: `user:read:user`, `meeting:read:list_meetings`, `cloud_recording:read:list_user_recordings`.
3. Copy the **Client ID** and **Client Secret** and export them:

```bash
export NIMBUS_OAUTH_ZOOM_CLIENT_ID=<client_id>
export NIMBUS_OAUTH_ZOOM_CLIENT_SECRET=<client_secret>
nimbus connector auth zoom
```

The access token and rotating refresh token are stored in the OS keystore under `zoom.oauth`. Token rotation is handled automatically by the Gateway's single-flight refresh lock (Zoom invalidates the entire token chain on refresh-token reuse, so only one refresh runs at a time).

The connector indexes both scheduled meetings (`zoom:meeting`) and cloud-recording AI transcripts (`zoom:transcript`, prose-heavy). The `cloud_recording:read:list_user_recordings` scope above covers transcripts — no re-consent is needed beyond the initial `nimbus connector auth zoom`. New transcripts are picked up on the next sync cycle; `nimbus connector reindex zoom` forces an immediate pass.

---

## `nimbus connector detect`

Reuse a login you already have in `gh`, `aws`, `kubectl` or `gcloud` instead of creating a token.

```bash
nimbus connector detect
nimbus connector detect --source gh
nimbus connector detect --source gcloud --project acme-prod
nimbus connector detect --replace
nimbus connector detect --json
```

Lists what it finds, then — in a terminal — offers each one. With several gh accounts, AWS
profiles or kube contexts it asks which (Enter takes the active one); gcloud has no numbered pick —
its login is whatever `gcloud config list` currently reports active. Every adoption asks for your
approval (`connector.adoptLocalAuth`, a HITL action); without a terminal nothing is adopted.

| Source | What Nimbus stores | Stays in sync with the CLI? |
| --- | --- | --- |
| `gh` | a COPY of the token `gh auth token` prints, as `github.pat`, checked against GitHub first | No — `gh auth logout` does not disconnect Nimbus; run `detect --replace` after a re-login |
| `aws` | the profile name (+ its region); no key is copied | Yes — the aws CLI resolves the profile at every sync |
| `kubectl` | the kubeconfig path + context; nothing is copied | Yes — kubectl resolves it at every sync |
| `gcloud` | the account's login, and a project id; nothing is copied | Yes — gcloud resolves it at every sync |

`--project <id>` names the GCP project id to adopt. It is required when gcloud has no default
project of its own (`gcloud config list` reports `needs_project` — still offerable, unlike every
other non-`available` status) and optional otherwise, where it overrides gcloud's own default
project for this adoption only. A project number, or anything that does not match a GCP project id
shape, is refused rather than stored.

Detection is local: it reads gh's `hosts.yml`, runs `aws configure list-profiles` and
`kubectl config …`, and runs `gcloud config list --format json`; none of these makes a network
request. Adopting gh sends ONE request — the token check to `api.github.com/user` (to `<instance>/api/v3/user` for a GitHub Enterprise Server login) — recorded in
the egress ledger (`nimbus prove`); adopting gcloud makes none (`connector.auth gcp`'s gcloud arm
only writes Vault keys, so there is nothing to probe and no egress row for it). A GitHub Enterprise
Server login in `hosts.yml` is offered like github.com's, when its host name passes the same checks as
`connector auth github --api-base` (a `*.ghe.com` host, or a name with a path, scheme or space, is listed
as unsupported): adopting it runs `gh auth token --hostname <host>`, stores the token and
`github.api_base` together through the one `connector.auth` handler (so the check is made against that
instance before anything is stored), and the approval prompt names the host, the API root, the
one-instance rule and, when a GitHub credential is already stored, which instance it belongs to.
`--host <name>` narrows the walk to one `gh` host (`nimbus connector detect --source gh --host
ghe.example.com`); any GitHub login already configured needs `--replace`, and adopting github.com
while an Enterprise Server is stored removes `github.api_base`. Refused under `--demo`.

**`--json` is unstable** in this release: it prints the gateway's findings array as-is and may
change shape.
