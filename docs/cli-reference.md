# Nimbus CLI Reference

Complete reference for all `nimbus` commands. For installation see [`README.md`](./README.md). For architecture context see [`architecture.md`](./architecture.md).

**Three ways to use Nimbus interactively:**

- [`nimbus tui`](./cli/asking.md#nimbus-tui) — Ink terminal UI in one column: formatted answers as they stream, an approval box, one status line. Auto-falls back to the REPL on unsuitable terminals.
- [`nimbus repl`](./cli/asking.md#nimbus-repl) — line-based readline loop for scripts, SSH, CI, and other headless environments. `nimbus` with no arguments on an interactive shell is an alias.
- `nimbus <command>` — one-shot commands, on the pages under [Commands](#commands) (`ask`, `search`, `query`, `run`, `status`, `doctor`, `diag`, …).

---

## Global Flags

These flags are accepted by most commands, which silently ignore any dash-argument they do not define. Five surfaces are the exception and hard-reject an unrecognised flag: `nimbus search` (throws on any argument starting with `-`), `nimbus glossary`, `nimbus update` (which rejects anything other than `--check` / `--yes` / `-y`), `nimbus deploy annotate`, and `nimbus tribal capture`.

| Flag | Description |
|---|---|
| `--help`, `-h` | Print the command's usage and exit `0`, without contacting the Gateway and without doing anything: `nimbus <command> [subcommand] [args] --help` never connects, never writes (`nimbus index add <path> --help` registers nothing). One check in the CLI dispatcher covers every command and subcommand. A few commands with a longer usage of their own (`config`, `connector`, `db`, `query`, …) print that text for a leading `--help`, and `nimbus connector auth <service> --help` prints what that service needs for a sign-in. |
| `--version`, `-v` | Print Nimbus version and exit |
| `NO_COLOR` (env var, not a flag) | Disable ANSI colour output. There is no `--no-color` flag. |
| `--json` | Machine-readable JSON output — **per-command**, not global. Only the commands whose Options table or examples list it change their output; anywhere else it is silently ignored (top level, `--json` only suppresses the interactive banner). |
| `--demo` | Run this command against the isolated **demo root** (`<data dir>/demo`) instead of your real install: its own config, data and logs, plus a separate IPC endpoint and an in-memory (never-persisted) vault in place of the OS credential store. Global — stripped before the command runs, so `nimbus --demo status` runs `status`. Equivalent to `NIMBUS_DEMO=1`. The demo root starts empty. See invariant I41. |

### The `--json` contract

Every command that documents `--json` obeys the same four rules, so a script can rely on them without
reading the command's implementation:

1. **stdout is the document, and nothing else.** With `--json`, stdout carries exactly one JSON value
   (pretty-printed, 2-space indent) — no banner, no table, no empty-state hint, no progress line. `nimbus <cmd> --json | jq` always works.
2. **Diagnostics go to stderr.** Warnings, hints, and degradation notes are written to stderr, never
   mixed into the document.
3. **Exit codes are unchanged by `--json`.** A command that exits `1` on a finding (e.g. `nimbus db verify`) still does so. A command that *fails* prints its error to stderr, exits non-zero, and emits **no JSON at all** — check the exit code, not the presence of output. This covers failures raised before the command can build a document at all, including the one most likely to bite a monitoring script: `nimbus status --json` against a **stale state file** whose socket has no listener. Connecting to the socket throws (`connect ENOENT` / `ECONNREFUSED`) before any JSON exists, so stdout stays empty and the process exits `1` — exactly as `nimbus status` without `--json` does. The error is the friendly `Gateway is not running. Start with: nimbus start` line, followed by the stale pid `gateway.json` names. Do not expect a `running: false` document there.
4. **The shape is the gateway's own payload, unwrapped.** There is no `{ ok, data }` envelope: list commands emit a JSON array, single-result commands a JSON object, with the gateway's own field names. Pre-rendered human strings (the `formatted` blob some gateway methods return) are dropped rather than embedded.

---

## Commands

Each page describes one group of commands with its settings. `nimbus <command> --help` prints the short form.
Two guides stand beside them: [Nimbus in CI](./cli/use-in-ci.md) and [the pre-commit hook](./cli/pre-commit.md).

| Page | What it covers |
| --- | --- |
| [Getting started and the demo](./cli/getting-started.md) | Connect the first services, see a first result, or try Nimbus on made-up data. |
| [The gateway](./cli/gateway.md) | Start and stop the background process, check its health, serve its HTTP API and keep it up to date. |
| [Asking and searching](./cli/asking.md) | Questions in plain words, searches of the index, the terminal app, saved conversations and what Nimbus remembers of them. |
| [Models](./cli/models.md) | Which local or remote model answers, how to choose one, and where its settings are. |
| [Briefs about code and teams](./cli/briefs.md) | The built-in agents that answer one question each: who knows this, what does this change touch, why is this line here. Also the settings every brief shares. |
| [Glossary, decisions and preparation](./cli/decisions.md) | What the team's words mean, what was decided and why, what could go wrong before a change, and your own record for a review. |
| [Your day](./cli/daily.md) | What happened while you were away, what you did, and what waits for you. |
| [On call and incidents](./cli/on-call.md) | The state of your shift, an incident's timeline and suspects, a draft for the status page, and infrastructure that drifted. |
| [Cost](./cli/cost.md) | What cloud, CI and AI services cost, who caused it, budgets, anomalies and reports, and every cost setting. |
| [Where cost data comes from](./cli/cost-sources.md) | How to connect each bill, what is read from it and how its lines are stored. |
| [Deployments and delivery metrics](./cli/ci-cd.md) | Delivery metrics, a scorecard for each service, a check before a deployment and a record after it. |
| [Editors and coding agents](./cli/coding-agents.md) | The MCP server that editors and coding agents talk to, what they may propose, and how you decide on it. |
| [Security findings and protection](./cli/security.md) | Findings from scanners in one list, a scan for secrets, customer data that must not leave, decoy credentials and the emergency stop. |
| [Dependencies and access](./cli/supply-chain.md) | Dependency updates and their risk, who signs what you ship, cloud permissions nobody uses, and the sources behind them. |
| [Running code and using the computer](./cli/execution.md) | Code in a sandbox, and sessions in which a model works in a browser or a terminal while you approve. |
| [Images, audio and video](./cli/media.md) | Descriptions and transcripts of media in the index, and when a remote model may see one. |
| [Overnight agents](./cli/fleet.md) | Jobs that run while the computer is idle, their schedule and their digest. |
| [Generated tools](./cli/tool.md) | Small tools a model writes for one task, how you review them, and what they may reach. |
| [Signing in to services](./cli/connector-auth.md) | Connect a service with your browser or a token, or let Nimbus find the credentials you already have. |
| [Connectors](./cli/connectors.md) | Watch the syncs of the services you connected, change how often they run, and remove or move them. |
| [Connector writes and your own MCP servers](./cli/connector-writes.md) | Which services the model may change, each change approved by you, and MCP servers you add yourself. |
| [Configuration and profiles](./cli/configuration.md) | Read and change settings, the settings file with all its tables, and separate profiles. |
| [Teams and the local network](./cli/team.md) | Pair with a teammate's gateway, share a namespace, approve together, and reach your own machine over the local network. |
| [Identity, policy and chat](./cli/organization.md) | Sign-in with an identity provider, a signed policy for everyone, the chat bot and the capture of answered questions. |
| [Sharing a session](./cli/share.md) | Publish, forward and verify a redacted, signed copy of a session. |
| [What left the machine and who approved it](./cli/egress-and-audit.md) | The ledger of outgoing requests, proofs from it, and the audit log. |
| [The index and your data](./cli/index-and-data.md) | Folders in the index, its health and rebuilds, the database file, export, import and deletion, and benchmarks. |
| [People](./cli/people.md) | One person behind many accounts: list, search and link. |
| [Extensions](./cli/extensions.md) | Install, approve, inspect, update and remove extensions, choose the registries they come from, and see what the trust feed says. |
| [Writing and publishing extensions](./cli/extension-authoring.md) | Scaffold, test, evaluate, sign and publish an extension, and run a registry or a trust feed of your own. |
| [Workflows and watchers](./cli/workflows.md) | Saved steps that run on demand or on a schedule, and notices when something happens. |
| [The web clipper](./cli/clip.md) | Pair a browser, set what it may send, and manage saved pages. |
| [Credentials](./cli/vault.md) | Store, list and delete secrets, and choose where they are kept on Linux. |

### Every command by name

| `nimbus` … | Described under |
| --- | --- |
| `access` | [`unused`](./cli/supply-chain.md#nimbus-access-unused), [`draft`](./cli/supply-chain.md#nimbus-access-draft) |
| `admin` | [`status`](./cli/gateway.md#nimbus-admin-status), [`console`](./cli/gateway.md#nimbus-admin-console), [`token`](./cli/gateway.md#nimbus-admin-token) |
| `agent` | [Editors and coding agents](./cli/coding-agents.md#nimbus-agent) |
| `approvals` | [Editors and coding agents](./cli/coding-agents.md#nimbus-approvals) |
| `approve` | [Editors and coding agents](./cli/coding-agents.md#nimbus-approve) |
| `ask` | [Asking and searching](./cli/asking.md#nimbus-ask) |
| `audit` | [What left the machine and who approved it](./cli/egress-and-audit.md#nimbus-audit), [`--door`](./cli/egress-and-audit.md#nimbus-audit---door-agentmodelworkflowother---proposer-label----proposerlabel---since-dur---limit-n---json), [`replay`](./cli/egress-and-audit.md#nimbus-audit-replay-incident-id---json), [`standing`](./cli/egress-and-audit.md#nimbus-audit-standing), [`verify`](./cli/egress-and-audit.md#nimbus-audit-verify), [`export`](./cli/egress-and-audit.md#nimbus-audit-export) |
| `bench` | [The index and your data](./cli/index-and-data.md#nimbus-bench) |
| `briefing` | [Your day](./cli/daily.md#nimbus-briefing) |
| `captures` | [Editors and coding agents](./cli/coding-agents.md#nimbus-captures) |
| `catalog` | [Briefs about code and teams](./cli/briefs.md#nimbus-catalog) |
| `catchup` | [Your day](./cli/daily.md#nimbus-catchup) |
| `changelog` | [Briefs about code and teams](./cli/briefs.md#nimbus-changelog) |
| `chatops` | [`status`](./cli/organization.md#nimbus-chatops-status), [`start`](./cli/organization.md#nimbus-chatops-start--nimbus-chatops-stop), [`stop`](./cli/organization.md#nimbus-chatops-start--nimbus-chatops-stop), [`test`](./cli/organization.md#nimbus-chatops-test-message) |
| `clip` | [`pair`](./cli/clip.md#nimbus-clip-pair---label-device---scopes-ab), [`scopes`](./cli/clip.md#nimbus-clip-scopes-label---set-ab), [`list`](./cli/clip.md#nimbus-clip-list---tag-t---limit-n---json), [`delete`](./cli/clip.md#nimbus-clip-delete-idurl--nimbus-clip-delete---all---yes), [`status`](./cli/clip.md#nimbus-clip-status), [`revoke`](./cli/clip.md#nimbus-clip-revoke-label--all) |
| `computer` | [Running code and using the computer](./cli/execution.md#nimbus-computer) |
| `config` | [`get`](./cli/configuration.md#nimbus-config-get-key), [`set`](./cli/configuration.md#nimbus-config-set-key-value), [`list`](./cli/configuration.md#nimbus-config-list), [`explain`](./cli/configuration.md#nimbus-config-explain-path---json), [`validate`](./cli/configuration.md#nimbus-config-validate), [`edit`](./cli/configuration.md#nimbus-config-edit) |
| `conflicts` | [Briefs about code and teams](./cli/briefs.md#nimbus-conflicts) |
| `connector` | [`auth`](./cli/connector-auth.md#nimbus-connector-auth-service), [`detect`](./cli/connector-auth.md#nimbus-connector-detect), [`list`](./cli/connectors.md#nimbus-connector-list), [`status`](./cli/connectors.md#nimbus-connector-status-name), [`sync`](./cli/connectors.md#nimbus-connector-sync-name), [`pause`](./cli/connectors.md#nimbus-connector-pause-name--resume-name), [`resume`](./cli/connectors.md#nimbus-connector-pause-name--resume-name), [`set-interval`](./cli/connectors.md#nimbus-connector-set-interval-name-duration), [`history`](./cli/connectors.md#nimbus-connector-history-name), [`reindex`](./cli/connectors.md#nimbus-connector-reindex-name), [`remove`](./cli/connectors.md#nimbus-connector-remove-name), [`migrate list`](./cli/connectors.md#nimbus-connector-migrate-list--accept-id--decline-id--retry), [`migrate accept`](./cli/connectors.md#nimbus-connector-migrate-list--accept-id--decline-id--retry), [`migrate decline`](./cli/connectors.md#nimbus-connector-migrate-list--accept-id--decline-id--retry), [`migrate retry`](./cli/connectors.md#nimbus-connector-migrate-list--accept-id--decline-id--retry), [`writes enable`](./cli/connector-writes.md#nimbus-connector-writes-enable-service---wave-234--disable-service--status---json), [`writes disable`](./cli/connector-writes.md#nimbus-connector-writes-enable-service---wave-234--disable-service--status---json), [`writes status`](./cli/connector-writes.md#nimbus-connector-writes-enable-service---wave-234--disable-service--status---json), [`add`](./cli/connector-writes.md#nimbus-connector-add---mcp-mcp_id---read-path---write-dir---net-hostport---model----command-args), [`tools`](./cli/connector-writes.md#nimbus-connector-tools-mcp_id---json), [`call`](./cli/connector-writes.md#nimbus-connector-call-mcp_id-tool---input-json---json) |
| `cost` | [`anomalies`](./cli/cost.md#nimbus-cost-anomalies), [`waste`](./cli/cost.md#nimbus-cost-waste), [`budget create`](./cli/cost.md#nimbus-cost-budget-create-and-nimbus-cost-anomaly-answer), [`anomaly answer`](./cli/cost.md#nimbus-cost-budget-create-and-nimbus-cost-anomaly-answer), [`products`](./cli/cost.md#nimbus-cost-products-and-nimbus-cost-internal), [`internal`](./cli/cost.md#nimbus-cost-products-and-nimbus-cost-internal), [`why`](./cli/cost.md#nimbus-cost-why-and-nimbus-cost-rules-check), [`rules check`](./cli/cost.md#nimbus-cost-why-and-nimbus-cost-rules-check), [`report`](./cli/cost.md#nimbus-cost-report), [`report schedule`](./cli/cost.md#nimbus-cost-report-schedule), [`carbon`](./cli/cost.md#nimbus-cost-carbon), [`carbon import`](./cli/cost.md#nimbus-cost-carbon-import), [`import`](./cli/cost.md#nimbus-cost-import) |
| `data` | [`export`](./cli/index-and-data.md#nimbus-data-export), [`import`](./cli/index-and-data.md#nimbus-data-import-bundle), [`delete`](./cli/index-and-data.md#nimbus-data-delete---service-name) |
| `db` | [`verify`](./cli/index-and-data.md#nimbus-db-verify), [`repair`](./cli/index-and-data.md#nimbus-db-repair), [`snapshot`](./cli/index-and-data.md#nimbus-db-snapshot), [`compact`](./cli/index-and-data.md#nimbus-db-compact), [`restore`](./cli/index-and-data.md#nimbus-db-restore-snapshot), [`snapshots list`](./cli/index-and-data.md#nimbus-db-snapshots-list--nimbus-db-backups-list), [`backups list`](./cli/index-and-data.md#nimbus-db-snapshots-list--nimbus-db-backups-list), [`snapshots prune`](./cli/index-and-data.md#nimbus-db-snapshots-prune) |
| `decisions` | [Glossary, decisions and preparation](./cli/decisions.md#nimbus-decisions) |
| `demo` | [Getting started and the demo](./cli/getting-started.md#nimbus-demo) |
| `deploy` | [`preflight`](./cli/ci-cd.md#nimbus-deploy-preflight), [`annotate`](./cli/ci-cd.md#nimbus-deploy-annotate) |
| `deps` | [`update`](./cli/supply-chain.md#nimbus-deps-update), [`audit-history`](./cli/supply-chain.md#nimbus-deps-audit-history) |
| `desktop` | [The gateway](./cli/gateway.md#nimbus-desktop) |
| `diag` | [The gateway](./cli/gateway.md#nimbus-diag), [`slow-queries`](./cli/gateway.md#nimbus-diag-slow-queries) |
| `doctor` | [The gateway](./cli/gateway.md#nimbus-doctor), [`--fix-keyring`](./cli/gateway.md#nimbus-doctor---fix-keyring) |
| `egress` | [What left the machine and who approved it](./cli/egress-and-audit.md#nimbus-egress--nimbus-egress-verify), [`verify`](./cli/egress-and-audit.md#nimbus-egress--nimbus-egress-verify), [`prune`](./cli/egress-and-audit.md#nimbus-egress-prune---before-isoepoch----older-than-duration) |
| `eval` | [Writing and publishing extensions](./cli/extension-authoring.md#nimbus-eval---package-dir---suite-file---json--nimbus-eval---package-dir---record-inputsjson---out-file---force---json--nimbus-eval---extension-id---json--nimbus-eval---installed---threshold-n---json) |
| `excellence` | [Deployments and delivery metrics](./cli/ci-cd.md#nimbus-excellence) |
| `exec` | [Running code and using the computer](./cli/execution.md#nimbus-exec) |
| `expert` | [Briefs about code and teams](./cli/briefs.md#nimbus-expert) |
| `explain` | [`last`](./cli/asking.md#nimbus-explain-last---json) |
| `extension` | [`install`](./cli/extensions.md#nimbus-extension-install-path--id---registry-name---version-v---channel-beta---accept-publisher-key-fingerprint---publisher-key-path---yes), [`rehash`](./cli/extensions.md#nimbus-extension-rehash-id---yes), [`approve`](./cli/extensions.md#nimbus-extension-approve-id---model---network-abnone), [`revoke`](./cli/extensions.md#nimbus-extension-revoke-id), [`credential set`](./cli/extensions.md#nimbus-extension-credential-set-id-name--nimbus-extension-credential-status-id), [`credential status`](./cli/extensions.md#nimbus-extension-credential-set-id-name--nimbus-extension-credential-status-id), [`list`](./cli/extensions.md#nimbus-extension-list---tree---json), [`info`](./cli/extensions.md#nimbus-extension-info-id---deps---registry-name----remote---json), [`search`](./cli/extensions.md#nimbus-extension-search-query---json), [`enable`](./cli/extensions.md#nimbus-extension-enable-name--disable-name), [`disable`](./cli/extensions.md#nimbus-extension-enable-name--disable-name), [`audit`](./cli/extensions.md#nimbus-extension-audit-id---json), [`verify-provenance`](./cli/extensions.md#nimbus-extension-verify-provenance-id---json), [`remove`](./cli/extensions.md#nimbus-extension-remove-name---yes---force---clean-deps---json), [`update`](./cli/extensions.md#nimbus-extension-update-id---check---to-version---accept-publisher-key-fingerprint---json), [`downgrade`](./cli/extensions.md#nimbus-extension-downgrade-id---to-version---json), [`report`](./cli/extensions.md#nimbus-extension-report-id), [`sponsor`](./cli/extensions.md#nimbus-extension-sponsor-id---registry-name---index-n), [`keygen`](./cli/extension-authoring.md#nimbus-extension-keygen---out-path---force), [`sign`](./cli/extension-authoring.md#nimbus-extension-sign-ext-dir---key-path), [`pack`](./cli/extension-authoring.md#nimbus-extension-pack-dir---out-file), [`key rotate`](./cli/extension-authoring.md#nimbus-extension-key-rotaterevoke), [`key revoke`](./cli/extension-authoring.md#nimbus-extension-key-rotaterevoke), [`publish`](./cli/extension-authoring.md#nimbus-extension-publish-dir---registry-repo-ownerrepo---clone-path---channel-stablebeta---statement-file---no-pr), [`clone`](./cli/extension-authoring.md#nimbus-extension-clone-id---registry-name---version-v---into-dir---publisher-id---json) |
| `flags` | [`list`](./cli/on-call.md#nimbus-flags-listshow), [`show`](./cli/on-call.md#nimbus-flags-listshow) |
| `fleet` | [`status`](./cli/fleet.md#nimbus-fleet-status), [`list`](./cli/fleet.md#nimbus-fleet-list), [`briefs`](./cli/fleet.md#nimbus-fleet-briefs), [`show`](./cli/fleet.md#nimbus-fleet-show-id), [`run`](./cli/fleet.md#nimbus-fleet-run-job---force), [`digest`](./cli/fleet.md#nimbus-fleet-digest) |
| `ghost` | [Briefs about code and teams](./cli/briefs.md#nimbus-ghost) |
| `glossary` | [Glossary, decisions and preparation](./cli/decisions.md#nimbus-glossary) |
| `guard` | [Security findings and protection](./cli/security.md#nimbus-guard) |
| `honeytoken` | [Security findings and protection](./cli/security.md#nimbus-honeytoken) |
| `huddle` | [Briefs about code and teams](./cli/briefs.md#nimbus-huddle) |
| `iac` | [`drift`](./cli/on-call.md#nimbus-iac-drift---workdir-dir---json--nimbus-iac-drift---latest---json), [`accept-drift`](./cli/on-call.md#nimbus-iac-accept-drift---workdir-dir---json) |
| `identity` | [`login`](./cli/organization.md#nimbus-identity-login), [`status`](./cli/organization.md#nimbus-identity-status), [`logout`](./cli/organization.md#nimbus-identity-logout), [`list-bindings`](./cli/organization.md#nimbus-identity-list-bindings-email), [`bind`](./cli/organization.md#nimbus-identity-bind-email-peerid--unbind-peerid), [`unbind`](./cli/organization.md#nimbus-identity-bind-email-peerid--unbind-peerid) |
| `impact` | [Briefs about code and teams](./cli/briefs.md#nimbus-impact) |
| `incident` | [On call and incidents](./cli/on-call.md#nimbus-incident) |
| `index` | [`add`](./cli/index-and-data.md#nimbus-index-add-path), [`list`](./cli/index-and-data.md#nimbus-index-list--nimbus-index-remove-path), [`remove`](./cli/index-and-data.md#nimbus-index-list--nimbus-index-remove-path), [`reembed`](./cli/index-and-data.md#nimbus-index-reembed), [`health`](./cli/index-and-data.md#nimbus-index-health), [`rebody`](./cli/index-and-data.md#nimbus-index-rebody), [`regraph`](./cli/index-and-data.md#nimbus-index-regraph) |
| `init` | [Getting started and the demo](./cli/getting-started.md#nimbus-init) |
| `janitor` | [Briefs about code and teams](./cli/briefs.md#nimbus-janitor) |
| `lan` | [`status`](./cli/team.md#nimbus-lan-status), [`open`](./cli/team.md#nimbus-lan-open), [`close`](./cli/team.md#nimbus-lan-close), [`peers`](./cli/team.md#nimbus-lan-peers), [`grant`](./cli/team.md#nimbus-lan-grant-peerid), [`revoke`](./cli/team.md#nimbus-lan-revoke-peerid), [`remove`](./cli/team.md#nimbus-lan-remove-peerid) |
| `llm` | [`status`](./cli/models.md#nimbus-llm-status), [`use`](./cli/models.md#nimbus-llm-use) |
| `mcp-server` | [Editors and coding agents](./cli/coding-agents.md#nimbus-mcp-server) |
| `media` | [`understand`](./cli/media.md#nimbus-media-understand), [`allow-remote`](./cli/media.md#nimbus-media-allow-remote--grant-remote-vision-consent-per-artifact), [`grants list`](./cli/media.md#nimbus-media-grants-list--nimbus-media-grants-revoke), [`grants revoke`](./cli/media.md#nimbus-media-grants-list--nimbus-media-grants-revoke) |
| `memory` | [`list`](./cli/asking.md#nimbus-memory-list---json--nimbus-memory-forget-id----all), [`forget`](./cli/asking.md#nimbus-memory-list---json--nimbus-memory-forget-id----all) |
| `metrics` | [`dora`](./cli/ci-cd.md#nimbus-metrics-dora) |
| `negotiate` | [Glossary, decisions and preparation](./cli/decisions.md#nimbus-negotiate) |
| `notifications` | [The gateway](./cli/gateway.md#nimbus-notifications) |
| `oncall` | [On call and incidents](./cli/on-call.md#nimbus-oncall), [`now`](./cli/on-call.md#nimbus-oncall-now), [`handoff`](./cli/on-call.md#nimbus-oncall-handoff), [`pushed`](./cli/on-call.md#nimbus-oncall-pushed) |
| `owners` | [Briefs about code and teams](./cli/briefs.md#nimbus-owners) |
| `pack` | [Briefs about code and teams](./cli/briefs.md#nimbus-pack) |
| `panic` | [Security findings and protection](./cli/security.md#nimbus-panic) |
| `people` | [`list`](./cli/people.md#nimbus-people-list---unlinked---limit-n---not-reviewed---since-7d---explain---json), [`search`](./cli/people.md#nimbus-people-search-query---limit-n), [`get`](./cli/people.md#nimbus-people-get-id), [`items`](./cli/people.md#nimbus-people-items-id---limit-n), [`link`](./cli/people.md#nimbus-people-link-id-a-id-b) |
| `policy` | [`show`](./cli/organization.md#nimbus-policy-show), [`verify`](./cli/organization.md#nimbus-policy-verify), [`sign`](./cli/organization.md#nimbus-policy-sign-filetoml--nimbus-policy-push-filetoml), [`push`](./cli/organization.md#nimbus-policy-sign-filetoml--nimbus-policy-push-filetoml), [`trust`](./cli/organization.md#nimbus-policy-trust-pubkeybase64), [`refetch`](./cli/organization.md#nimbus-policy-refetch), [`freeze`](./cli/organization.md#nimbus-policy-freeze---yes) |
| `posture` | [Security findings and protection](./cli/security.md#nimbus-posture) |
| `pre-mortem` | [Glossary, decisions and preparation](./cli/decisions.md#nimbus-pre-mortem) |
| `pre-review` | [Briefs about code and teams](./cli/briefs.md#nimbus-pre-review) |
| `preflight` | [Briefs about code and teams](./cli/briefs.md#nimbus-preflight) |
| `profile` | [`create`](./cli/configuration.md#nimbus-profile-create-name), [`list`](./cli/configuration.md#nimbus-profile-list), [`switch`](./cli/configuration.md#nimbus-profile-switch-name), [`delete`](./cli/configuration.md#nimbus-profile-delete-name---yes) |
| `prove` | [What left the machine and who approved it](./cli/egress-and-audit.md#nimbus-prove-query), [`--by-proposer`](./cli/egress-and-audit.md#nimbus-prove---by-proposer---since-dur---proposer-label----proposerlabel---json) |
| `query` | [Asking and searching](./cli/asking.md#nimbus-query) |
| `registry` | [`add`](./cli/extensions.md#nimbus-registry-addlistrefreshremove), [`list`](./cli/extensions.md#nimbus-registry-addlistrefreshremove), [`refresh`](./cli/extensions.md#nimbus-registry-addlistrefreshremove), [`remove`](./cli/extensions.md#nimbus-registry-addlistrefreshremove), [`maintain init`](./cli/extension-authoring.md#nimbus-registry-maintain-initaddremoverevoke-keytakedownset-report-urlset-liveness-key), [`maintain add`](./cli/extension-authoring.md#nimbus-registry-maintain-initaddremoverevoke-keytakedownset-report-urlset-liveness-key), [`maintain remove`](./cli/extension-authoring.md#nimbus-registry-maintain-initaddremoverevoke-keytakedownset-report-urlset-liveness-key), [`maintain revoke-key`](./cli/extension-authoring.md#nimbus-registry-maintain-initaddremoverevoke-keytakedownset-report-urlset-liveness-key), [`maintain takedown`](./cli/extension-authoring.md#nimbus-registry-maintain-initaddremoverevoke-keytakedownset-report-urlset-liveness-key), [`maintain set-report-url`](./cli/extension-authoring.md#nimbus-registry-maintain-initaddremoverevoke-keytakedownset-report-urlset-liveness-key), [`maintain set-liveness-key`](./cli/extension-authoring.md#nimbus-registry-maintain-initaddremoverevoke-keytakedownset-report-urlset-liveness-key) |
| `repl` | [Asking and searching](./cli/asking.md#nimbus-repl) |
| `run` | [Asking and searching](./cli/asking.md#nimbus-run) |
| `scaffold` | [`mcp`](./cli/extension-authoring.md#nimbus-scaffold-mcp-name), [`extension`](./cli/extension-authoring.md#nimbus-scaffold-extension-name---publisher-id---from-openapi-pathurl---max-operations-n) |
| `schedule` | [`list`](./cli/workflows.md#nimbus-schedule-list---json) |
| `scim` | [`status`](./cli/organization.md#nimbus-scim-status), [`set-token`](./cli/organization.md#nimbus-scim-set-token-token), [`list-users`](./cli/organization.md#nimbus-scim-list-users), [`deprovision`](./cli/organization.md#nimbus-scim-deprovision-email) |
| `search` | [Asking and searching](./cli/asking.md#nimbus-search) |
| `security` | [Security findings and protection](./cli/security.md#nimbus-security-target), [`triage`](./cli/security.md#nimbus-security-triage), [`scan`](./cli/security.md#nimbus-security-scan) |
| `serve` | [The gateway](./cli/gateway.md#nimbus-serve) |
| `services` | [`list`](./cli/on-call.md#nimbus-services-listshow), [`show`](./cli/on-call.md#nimbus-services-listshow) |
| `session` | [`list`](./cli/asking.md#nimbus-session-list--clear--recall--title--pin--unpin), [`clear`](./cli/asking.md#nimbus-session-list--clear--recall--title--pin--unpin), [`recall`](./cli/asking.md#nimbus-session-list--clear--recall--title--pin--unpin), [`title`](./cli/asking.md#nimbus-session-list--clear--recall--title--pin--unpin), [`pin`](./cli/asking.md#nimbus-session-list--clear--recall--title--pin--unpin), [`unpin`](./cli/asking.md#nimbus-session-list--clear--recall--title--pin--unpin) |
| `share` | [`create`](./cli/share.md#nimbus-share-create-session-id), [`list`](./cli/share.md#nimbus-share-list---all), [`prune`](./cli/share.md#nimbus-share-prune), [`pubkey`](./cli/share.md#nimbus-share-pubkey), [`approve`](./cli/share.md#nimbus-share-approve-request-id--nimbus-share-reject-request-id), [`reject`](./cli/share.md#nimbus-share-approve-request-id--nimbus-share-reject-request-id), [`forward`](./cli/share.md#nimbus-share-forward-contenthash---to-peer-peerid), [`inbox`](./cli/share.md#nimbus-share-inbox---all) |
| `standup` | [Your day](./cli/daily.md#nimbus-standup) |
| `start` | [The gateway](./cli/gateway.md#nimbus-start) |
| `stats` | [Deployments and delivery metrics](./cli/ci-cd.md#nimbus-stats) |
| `status` | [The gateway](./cli/gateway.md#nimbus-status) |
| `statuspage` | [`draft`](./cli/on-call.md#nimbus-statuspage-draft) |
| `stop` | [The gateway](./cli/gateway.md#nimbus-stop) |
| `supply-chain` | [Dependencies and access](./cli/supply-chain.md#nimbus-supply-chain) |
| `tail` | [Your day](./cli/daily.md#nimbus-tail) |
| `team` | [`discover`](./cli/team.md#nimbus-team-discover), [`pair`](./cli/team.md#nimbus-team-pair-hostport-code), [`namespace publish`](./cli/team.md#nimbus-team-namespace-publish-name---type-t---service-s), [`namespace grant`](./cli/team.md#nimbus-team-namespace-grant-ns-peerid-role---standing), [`namespace revoke`](./cli/team.md#nimbus-team-namespace-revoke-ns-peerid), [`query`](./cli/team.md#nimbus-team-query-ns-peerid-purpose), [`who-knows`](./cli/team.md#nimbus-team-who-knows-peerid-query), [`schedule`](./cli/team.md#nimbus-team-schedule-peerid---from-time---to-time---duration-minutes---json), [`consent approve`](./cli/team.md#nimbus-team-consent-requestid-approvedeny--nimbus-team-listen), [`consent deny`](./cli/team.md#nimbus-team-consent-requestid-approvedeny--nimbus-team-listen), [`listen`](./cli/team.md#nimbus-team-consent-requestid-approvedeny--nimbus-team-listen), [`vault put`](./cli/team.md#nimbus-team-vault-put-entry-service---secret-keyvalue), [`vault grant`](./cli/team.md#nimbus-team-vault-grant-entry-peerid-toolid), [`vault revoke`](./cli/team.md#nimbus-team-vault-revoke-entry-peerid-toolid), [`vault list`](./cli/team.md#nimbus-team-vault-list), [`invoke`](./cli/team.md#nimbus-team-invoke-peerid-entry-toolid---purpose-why---args-json), [`delegate`](./cli/team.md#nimbus-team-delegate-peerid---scope-kindvalue---expires-seconds), [`delegations`](./cli/team.md#nimbus-team-delegations), [`approve`](./cli/team.md#nimbus-team-approve-requestid---as-peerid--nimbus-team-deny-requestid---as-peerid), [`deny`](./cli/team.md#nimbus-team-approve-requestid---as-peerid--nimbus-team-deny-requestid---as-peerid), [`audit`](./cli/team.md#nimbus-team-audit-namespace---purpose-why---since-unixms), [`purge`](./cli/team.md#nimbus-team-purge---user-externalid---yes), [`revoke-peer`](./cli/team.md#nimbus-team-revoke-peer-fingerprintname---yes) |
| `telemetry` | [`show`](./cli/gateway.md#nimbus-telemetry-show), [`disable`](./cli/gateway.md#nimbus-telemetry-disable) |
| `test` | [Writing and publishing extensions](./cli/extension-authoring.md#nimbus-test) |
| `tool` | [Generated tools](./cli/tool.md#nimbus-tool) |
| `tribal` | [`status`](./cli/organization.md#nimbus-tribal-status), [`start`](./cli/organization.md#nimbus-tribal-start--nimbus-tribal-stop), [`stop`](./cli/organization.md#nimbus-tribal-start--nimbus-tribal-stop), [`list`](./cli/organization.md#nimbus-tribal-list-status), [`capture`](./cli/organization.md#nimbus-tribal-capture-cluster-id---target-notionconfluence), [`dismiss`](./cli/organization.md#nimbus-tribal-dismiss-cluster-id--nimbus-tribal-scan), [`scan`](./cli/organization.md#nimbus-tribal-dismiss-cluster-id--nimbus-tribal-scan) |
| `trust` | [`status`](./cli/extensions.md#nimbus-trust-status---json), [`refresh`](./cli/extensions.md#nimbus-trust-refresh---json), [`maintain`](./cli/extension-authoring.md#nimbus-trust-maintain---running-the-feed-nimbus-maintainers) |
| `tui` | [Asking and searching](./cli/asking.md#nimbus-tui) |
| `update` | [The gateway](./cli/gateway.md#nimbus-update) |
| `vault` | [`set`](./cli/vault.md#nimbus-vault-set-key), [`get`](./cli/vault.md#nimbus-vault-get-key), [`list`](./cli/vault.md#nimbus-vault-list-prefix), [`use sealed-file`](./cli/vault.md#nimbus-vault-use-sealed-file---key-file-path---systemd-credential----passphrase---start-empty), [`change-key`](./cli/vault.md#nimbus-vault-change-key---new-key-file-path---key-file-old-path), [`delete`](./cli/vault.md#nimbus-vault-delete-key) |
| `verify-share` | [Sharing a session](./cli/share.md#nimbus-verify-share-fileurl---replay---allow-unsigned) |
| `watch` | [`list`](./cli/workflows.md#nimbus-watch-list--pause-id--resume-id), [`pause`](./cli/workflows.md#nimbus-watch-list--pause-id--resume-id), [`resume`](./cli/workflows.md#nimbus-watch-list--pause-id--resume-id) |
| `why` | [Briefs about code and teams](./cli/briefs.md#nimbus-why) |
| `workflow` | [`save`](./cli/workflows.md#nimbus-workflow-save-name---file-path), [`list`](./cli/workflows.md#nimbus-workflow-list), [`export`](./cli/workflows.md#nimbus-workflow-export-name---out-file---author-label---force), [`import`](./cli/workflows.md#nimbus-workflow-import-file---replace---accept-signer-change---signer-fingerprint---schedule-cron---tz-zone---dry-run), [`unschedule`](./cli/workflows.md#nimbus-workflow-unschedule-name), [`resume`](./cli/workflows.md#nimbus-workflow-resume-runid---discard---json), [`run`](./cli/workflows.md#nimbus-workflow-run-name), [`delete`](./cli/workflows.md#nimbus-workflow-delete-name) |
| `wow` | [Getting started and the demo](./cli/getting-started.md#nimbus-wow) |

---

## Exit Codes

| Code | Meaning |
|---|---|
| `0` | Success |
| `1` | General error / warnings (e.g. `nimbus doctor` warnings, `nimbus db verify` findings) |
| `2` | Hard failure (e.g. `nimbus doctor` hard failures, Gateway unreachable) |
| `3` | `nimbus stop`: refused, because an approved infrastructure change runs. `nimbus init`: this repository was not indexed |

---

## Environment Variables

| Variable | Purpose |
|---|---|
| `NIMBUS_TELEMETRY_ENABLED` | Override `[telemetry].enabled` |
| `NIMBUS_TELEMETRY_ENDPOINT` | Override `[telemetry].endpoint` |
| `NIMBUS_CONFIG_DIR` | Override the platform config directory — **config only**. There is no data-directory override: the data directory is not relocatable by any `NIMBUS_*` variable except `NIMBUS_DEMO=1`, which moves config, data and logs into the isolated demo subtree `<dataDir>/demo` (invariant I41; the one exception is a gateway launched directly from a shell that exports `NIMBUS_GATEWAY_LOG_PATH`, which `nimbus --demo start` always overrides) rather than repointing the real ones (on Linux the real data directory follows `XDG_DATA_HOME`) — and additionally uses a separate IPC endpoint and an in-memory vault, neither of which lives under that subtree. |
| `NIMBUS_DEMO` | `1` runs the CLI and any Gateway it starts against the isolated demo root (invariant I41). Unset, empty or `0` is off; any other value is refused. Cannot be combined with `NIMBUS_CONFIG_DIR` or `NIMBUS_GATEWAY_SOCKET` — the combination is refused, because a demo process honouring either would reach your real config, Vault or gateway. A demo Gateway opens no OS credential store (an in-memory vault), does not reap Windows AppContainer profiles, and ignores `NIMBUS_HTTP_PORT` / `NIMBUS_METRICS_PORT`. |
| `NIMBUS_PROFILE` | Set the active profile at launch |
| `NIMBUS_EMBEDDING_MODEL_DIR` | Path to pre-downloaded MiniLM model weights (headless bundle) |
| `NIMBUS_EMBEDDINGS` | Set to `false` to disable background embedding generation after index upserts |
| `NIMBUS_ENGINE_CONTEXT_WINDOW_ITEMS` | Top-N index items passed in full to the agent after ranked search (1–200; default 10) |
| `NIMBUS_SEARCH_PRIORITY_JSON` | Per-service search priority weights (0–1) as a JSON object e.g. `{"github":0.8,"slack":0.7}` |
| `NIMBUS_ASK_MAX_STEPS` | Mastra tool-loop depth for `nimbus ask` sessions (1–64; default 20). When this budget stops a turn while the model still wanted tools, the answer ends with `Note: this answer stopped at the N-step tool budget before the model finished; it may be incomplete. Raise NIMBUS_ASK_MAX_STEPS to allow more.` (N is the cap), `nimbus explain last` records it, and `agent.invoke` sends the calling session an `agent.gasLimitReached` notification |
| `NIMBUS_MAX_AGENT_DEPTH` | Maximum sub-agent recursion depth for multi-agent tasks (1–10; default 3). Overrides `[llm] max_agent_depth` when set and valid |
| `NIMBUS_MAX_TOOL_CALLS_PER_SESSION` | Cap on sub-tasks one agent coordinator may fan out (1–200; default 20). Overrides `[llm] max_tool_calls_per_session` when set and valid. Exceeding it fails the brief with `ERR_AGENT_LIMIT_REACHED:` |
| `NIMBUS_RUN_QUERY_BENCH` | Set to `1` to enable strict `< 100ms` p95 assertion in the query latency benchmark |
| `NIMBUS_NOTIFICATIONS` | `off` (also `0` / `false`, case-insensitive) forces `[notifications] enabled = false`. It can only disable; no value enables notifications a config turned off. Test harnesses that boot a real gateway set it so no test raises a real notification |
| `NIMBUS_LOG_LEVEL` | `debug` / `info` / `warn` / `error` (default: `info`) |
| `NIMBUS_SQLITE_PATH` | **macOS only.** Path to a full `libsqlite3.dylib`. Checked first, ahead of the `libsqlite3.dylib` released builds ship beside the binaries and then the Homebrew prefixes (`/opt/homebrew/opt/sqlite/lib/`, then `/usr/local/opt/sqlite/lib/`). Bun links Apple's system SQLite on macOS, which has extension loading compiled out, so sqlite-vec — and therefore vector search, hybrid ranking and session-memory recall — needs one of these present; on a released install the bundled one always is, and this variable is an override rather than a requirement. Mainly useful on a dev checkout, where `process.execPath` is `bun` and no library sits beside it. Ignored on Linux and Windows, which use Bun's own full build. `nimbus doctor` reports the resolved state. |
| `NIMBUS_UPDATER_URL` | Override the update manifest URL (default: official endpoint) |
| `NIMBUS_UPDATER_DISABLE` | Set to `1` to disable all auto-update checks (any other value, `true` included, is ignored) |
| `NIMBUS_EXTENSIONS_DISABLE_AUTO_UPDATE` | Set to `1` to hard-disable the extension auto-update polling daemon at Gateway init |
| `NIMBUS_LAN_PORT` | Override the LAN TCP listen port (default: `7475`) |
| `NIMBUS_DEV_UPDATER_PUBLIC_KEY` | Override the embedded Ed25519 updater public key — for tests only |

---

## Platform Notes

| Platform | IPC Socket | Config Dir | Data Dir |
|---|---|---|---|
| Windows 10+ | `\\.\pipe\nimbus-gateway` | `%APPDATA%\Nimbus` | `%LOCALAPPDATA%\Nimbus\data` |
| macOS 13+ | `$TMPDIR/nimbus-gateway.sock` (when `TMPDIR` is unset or empty: `/tmp/nimbus-<uid>/nimbus-gateway.sock`, a private folder; see below) | `~/Library/Application Support/Nimbus` | `~/Library/Application Support/Nimbus` (same root as the config dir — there is no `/data` segment) |
| Ubuntu 22.04+ | `$XDG_RUNTIME_DIR/nimbus-gateway.sock` (when `XDG_RUNTIME_DIR` is unset or empty: `<temp dir>/nimbus-<uid>/nimbus-gateway.sock`, a private folder; see below) | `~/.config/nimbus` | `~/.local/share/nimbus` |

**The private socket folder (since IPC secrets S5).** Without `XDG_RUNTIME_DIR` (Linux) or `TMPDIR` (macOS), the socket used to sit in the shared temp folder, where another local user could create it first. It now lives in `nimbus-<uid>` inside the temp folder (`<uid>` is your numeric user id). The gateway creates that folder with mode `0700` and refuses to start the IPC listener if it exists but is not a private folder you own (a symbolic link, not a folder, someone else's, or a mode other than `0700`). The CLI, the desktop app and `@nimbus-dev/client` 0.22+ refuse to connect to a socket in any folder named `nimbus-<uid>` in the same case. The message names the folder. To fix it, set `XDG_RUNTIME_DIR` (Linux) or `TMPDIR` (macOS) to a private folder, or remove the folder, then start Nimbus again. An exported but empty `XDG_RUNTIME_DIR`, `TMPDIR`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME` or `XDG_CACHE_HOME` counts as unset.

---

## See Also

- [`README.md`](./README.md) — Quick start and overview
- [`architecture.md`](./architecture.md) — Subsystem design and data flow
- [`roadmap.md`](./roadmap.md) — Phase acceptance criteria and sequencing
- [`SECURITY.md`](./SECURITY.md) — Security model and vulnerability reporting
- [`docs/contributors/extension-author-walkthrough.md`](./contributors/extension-author-walkthrough.md) — Writing a connector extension
