/**
 * `nimbus help` — every command a user can type, grouped.
 *
 * It used to name 39 of the 65 registered commands. The 26 missing included NINE of the fourteen
 * agents, plus `prove`, `egress`, `share`, `update` and the whole team surface: built,
 * dispatchable, documented in the CLI reference, and discoverable only by someone who already
 * knew they existed. Nothing caught it — `audit:readme-cli` checks README→registry, the one
 * direction that cannot see a registry entry missing from here.
 *
 * GROUPED rather than one flat list, because completeness and usability pull against each other
 * at this size: 62 undifferentiated lines is a wall, and a wall is skimmed. The grouping is also
 * the part that does the discovery work — someone who does not know `negotiate` exists finds it
 * by reading the Agents heading, which a flat alphabetical list would never prompt.
 *
 * `help.test.ts` holds the set-difference guard over `COMMAND_NAMES` plus the one-entry
 * `HIDDEN_FROM_HELP` allow-list. Add a command to the registry without adding it here and that
 * test names it.
 */
import { CLI_REFERENCE_URL } from "../lib/docs-links.ts";

export const HELP_TEXT = `Nimbus CLI — local-first gateway client

Usage:
  nimbus <command> [options]        Add --help after a command for its own flags.

GETTING STARTED
  nimbus init [--no-sync]   Set Nimbus up: index this git repo (if any), ask what you do. Start here.
  nimbus wow [flags]        Guided tour of the index, ending on proof of what left your machine
  nimbus demo [--no-tour|stop|reset]  Try Nimbus on a synthetic org in an isolated demo root
  nimbus start [--no-wizard] Start gateway (background); omit first-run hint with --no-wizard
  nimbus stop [--force]     Stop gateway. Refused while an approved infrastructure change runs; --force ends that change
  nimbus status [--verbose] [--drift] [--json]   Ping gateway; --verbose adds health + index metrics
  nimbus doctor             Bun version, data dir, Linux vault (secret-tool), gateway state + IPC
  nimbus update             Update Nimbus, with the desktop app when it is installed (--check: only look)
  nimbus desktop            Open the installed Nimbus desktop app
  nimbus version            Show the installed Nimbus version (also: --version, -v)
  nimbus help               Show this message

ASK & SEARCH
  nimbus ask <query>        Natural language (needs LLM keys, or [llm] prefer_local + Ollama)
  nimbus explain last [--json]   X-ray the most recent ask — retrieval, ranking, what the model got
  nimbus search <q> …       Ranked index search (FTS + optional semantic)
  nimbus query --service <id> [--type <t>] [--since 7d] [--sql "SELECT …"] [--json | --pretty]
  nimbus repl [--session]   Interactive agent loop (TTY)
  nimbus tui                Rich Ink TUI (falls back to REPL on dumb terminals)

AGENTS — read-only briefs over the local index
  nimbus catchup [--since 3d]        Retrospective digest, weighted by your own involvement
  nimbus expert <topic>              Who has the most context on a topic or file
  nimbus impact <file|package|PR>    Reverse-dependency blast radius across services / pipelines
  nimbus why <ref>                   Why a line, file or PR is the way it is — six evidence lanes
  nimbus owners <path>               Who WROTE this code, from git blame (not an approval list)
  nimbus glossary [<term>] [--limit <n>] [--json] [--refresh | --rebuild [--yes]]
                              The team's own terminology, mined from the local index
  nimbus decisions [--since 90d]     Decisions buried in chat and docs, corroborated against the graph
  nimbus pre-mortem <epic>           Risk brief for a Jira epic, linear:<project>, monday:<item id> or AB#<number>
  nimbus pre-review <pr-url>         Lint-plus checks for a PR from this repo's merged history and your own reviews
  nimbus negotiate [--since 90d]     Your own contribution record, for a compensation conversation
  nimbus changelog [--since 7d]      Merged PRs, deployments and incidents in one window, per service
  nimbus excellence [--team <owner>] Top services by recent change: DORA, flags, incidents, security
  nimbus standup [--since 24h]       What YOU did — PRs, reviews, tickets, incidents, Slack
  nimbus oncall [--service <name>]   Your active incident, the deploy before it, and what shipped
  nimbus oncall now [--service <id>] Who is on call right now, from the index (PagerDuty, Jira Service Management)
  nimbus oncall handoff [--since ..]  Shift handoff brief: events, what is still open, watch-list (local index, no approval)
  nimbus memory list [--json] | forget <id>|--all  Long-term episodic memory ([memory] episodic = true): list or forget what was kept
  nimbus briefing [now|list|status] [--json]  Your morning briefing, built from the local index (no model, nothing leaves the machine)
  nimbus incident list [--cascade]|show <id>|timeline <id> [--version N] [--json]|investigate <id> [--live] [--json]  Incident records the gateway assembled from the local index, with the timeline, the live cascade and an index-only investigation (no model, nothing leaves the machine); --live also reads Sentry now, through the gate and the egress ledger
  nimbus incident remediate <id> [--pick N]|undo <act_id>|advisory on|off|status  The engine proposes remediations with evidence and a reversibility label; YOU run one (needs a terminal), undo a reversible one, or switch advisory mode
  nimbus statuspage draft [--out <file>]   A static status page (incidents, on call, DORA) written locally for you to review and publish
  nimbus flags list [--stale] [--service <id>]   Your indexed feature flags, and which are stale ([flags] stale_after_days)
  nimbus services list [--owned-by <team>]|show <id>   Your services (nimbus.toml, catalog-info.yaml, CODEOWNERS), each owner with its source

AGENTS THAT NEED PAIRED PEERS — see TEAM below; these query the federation mesh
  nimbus conflicts <file>            Teammates' recent PRs, tickets and commits that name the file
  nimbus ghost <file>                Ambient teammate context for a file, from paired peers
  nimbus huddle                      Team-scoped briefing across paired peers
  nimbus janitor <resource>          Is this cloud resource still in use by a teammate
  nimbus preflight <ref> --namespace <ns>   Ask downstream owners to verify your candidate ref

CONNECTORS & INDEX
  nimbus catalog [agents|connectors] [--json]   List agents and connectors with descriptions
  nimbus connector …        Register connectors, OAuth, user MCP (add --mcp), sync
  nimbus people …           Cross-service people graph (list, search, get, items, link)
  nimbus watch …            List/pause/resume index watchers
  nimbus index reembed …    Selective re-embedding to a target model; --yes for non-dry runs
  nimbus index rebody …     Re-fetch indexed depth (real outbound traffic); --yes for non-dry runs
  nimbus media understand …  Transcribe/caption indexed local media (local models only)
  nimbus session …          Session RAG memory (list, clear, recall — needs embeddings)

METRICS & CI/CD
  nimbus metrics dora --service <id> [--since 30d] [--json]   DORA four-key metrics
  nimbus stats <metric> --service <id> [--window 90d] [--bucket 1w]   Bucketed time series
  nimbus deploy preflight --service <id> --target-ref <ref> [--mode warn|block|off]
  nimbus deploy annotate --service <id> --sha <sha> …   Record a deployment for DORA
  nimbus bench --surface <id> [--runs N]   Performance benchmarks (from a source checkout only; the released binary has no bench runner)

PRIVACY & AUDIT
  nimbus prove [--since 7d] [--json]   What left this machine, from the append-only egress ledger
  nimbus prove --by-proposer [--since 7d] [--proposer <label>] [--json]   What outside agents proposed, by their own (unverified) label
  nimbus egress verify | prune   Verify the ledger chain; prune behind a HITL gate
  nimbus audit [--limit N]    Recent HITL audit rows
  nimbus audit --door <agent|model|workflow|other> [--proposer <label>] [--since 7d] [--limit N] [--json]
                              Audit rows by the door the action came through
  nimbus audit verify [--full]                 Check that no audit row was changed or removed since the last check; --full checks every row
  nimbus audit export --output <path>          Write every audit row to a JSON file
  nimbus audit replay <incident-id> [--json]   Rebuild what happened for an incident record: its versions, the actions Nimbus took, the prompts shown, both chains verified
  nimbus exec --code <src> | --file <path>   Run code in the sandbox, behind an approval prompt
                              (off by default; enable with [code_execution] enabled = true)
  nimbus tool create --description <d> --host <h> [--credential <h>=<tok>]   Owner-approved
                              generated tool (off by default; enable with [tool_generation]
                              enabled = true; drafting is local by default —
                              [tool_generation] drafting = "off" | "local" | "allow-remote")
  nimbus tool list [--json] | save <id> | revoke <id> | run <id> [--input <json>] [--json]
                              | credential set <id> <host> ...
  nimbus computer browser --origin <o> [--script-origin <o>]   HITL-gated browser session
                              (off by default; enable with [computer_use] enabled = true
                               and add "browser" to [computer_use] allowed_lanes)
  nimbus computer terminal --cwd <dir> [--shell <id>]   HITL-gated sandboxed shell; every
                              command line is approved in full before a byte reaches it
                              (needs "terminal" in [computer_use] allowed_lanes)
  nimbus computer sessions | close <id>   List / close computer-use sessions
  nimbus fleet status | list | briefs | show <id> | run <job> [--force] | digest [--since <dur>]
                              Overnight agent fleet (off by default; enable with
                              [fleet] enabled = true + a [[fleet.job]])
  nimbus eval --package <dir> [--suite <file>] [--json]
                              Run an extension package's eval suites in the sandbox; prints the score
  nimbus eval --extension <id> [--json]
                              Evaluate an installed extension (owner-approved, terminal only)
  nimbus eval --installed [--threshold <n>] [--json]
                              Evaluate every enabled extension (one approval); compare with the registry's score
  nimbus security <target>    Ranked scanner findings for a service, repo or team (local socket only)
  nimbus incident security <id>  Indicators, related sign-ins and exposed services of one incident (local socket only)
  nimbus supply-chain <target>  What changed since the last release, and who vouches for it
  nimbus access unused [<policy or principal>]
                              AWS permissions nobody used for 30 days or more
  nimbus access draft <policy> [--only <permission>]...
                              A pull request that takes them out of its Terraform (terminal only)
  nimbus posture [<target>]   Ranked cloud, runtime and IaC risks of an account, cluster or target
  nimbus security scan        Local security scan (secrets, vulnerable deps, risky IaC)
  nimbus deps update [<pkg>] [--service <id>] [--offline] [--json]
                              What each open Dependabot/Renovate PR changes for you, and its risk score
  nimbus deps audit-history <pkg> [--service <id>] [--json]
                              Each version of a package per repository, how long it stayed, incidents after it
  nimbus cost anomalies [--service <id>] [--days <n>] [--json]
                              Days whose cloud spend jumped over the 7-day baseline, from the local index
  nimbus cost waste [--service <id>] [--kind <kind>] [--json]
                              Orphaned or idle resources among the FinOps vendor's recommendations (read-only)
  nimbus cost import <file|dir> [--provider aws|azure|gcp] [--dry-run] [--json]
                              Import FOCUS CSV cost exports (AWS, Azure, Google Cloud) into the local index
  nimbus cost products|internal [--period <N>d|week|month] [--json|--csv]
                              Cost per product, or CI and dev/test cost, from your [[cost.rule]] rules
  nimbus cost why <product|service> [--period <N>d|week|month] [--json]
                              Why a cost changed: the spike day, what moved, the deploys, PRs and owners
  nimbus cost rules check [--period <N>d|week|month] [--json]
                              What each [[cost.rule]] matched and the largest unassigned groups
  nimbus cost report [<name> [--channel <kind>] [--json|--csv]]
                              List or render configured cost reports (Slack, Teams, email drafts); sends nothing
  nimbus cost report schedule <name> [--channel <kind>] [--json]
                              Save one scheduled workflow per report channel (cost-<report>-<kind>)
  nimbus cost budget create <service> --file <budget.json> [--json]
                              Make a budget at a cost vendor; you approve it by typing its name at the prompt
  nimbus cost anomaly answer <id> yes|no|expected [--json]
                              Tell CloudHealth whether a cost anomaly was expected; it cannot be taken back
  nimbus data export|import|delete   Encrypted bundle export/import; per-service deletion
  nimbus vault set|get|delete|list   Secrets (OS credential store — never config, never logs)
  nimbus vault use sealed-file --key-file <path> | --passphrase   Linux without a keyring: one encrypted file
  nimbus vault change-key   Change the passphrase or key file of that file
  nimbus telemetry show | disable

SHARING
  nimbus share create|list|prune|approve|forward|inbox   Redacted, signed, owner-approved share
  nimbus verify-share <file>       Verify a share's signature
  nimbus clip pair|status|revoke   Pair a browser for web clipping

TEAM (multi-machine — optional)
  nimbus team …             Peer pairing, namespaces, grants, federated queries
  nimbus identity …         OIDC SSO device-code login and operator bindings
  nimbus scim …             SCIM v2 provisioning
  nimbus policy …           Signed org policy (tighten-only); freeze a possibly stolen anchor
  nimbus guard status|rebuild   Customer-data guard: fingerprint counts; rebuild them from the index
  nimbus guard reveal <item>    Show one item's customer data to agents for a while (typed approval)
  nimbus honeytoken plant       Put fake credentials in .env.local; be told when Nimbus sees one
  nimbus honeytoken alerts      Where a planted credential was seen (list, ack <id>, remove <id>)
  nimbus panic [--plan]     Emergency revoke: cut every door, rotate keys; --plan prints the card
  nimbus chatops …          Slack/Teams operator surface
  nimbus tribal …           Tribal-knowledge capture to Notion/Confluence
  nimbus lan …              LAN server exposure controls
  nimbus admin …            Admin console surfaces

AUTOMATION & EXTENSIONS
  nimbus workflow …         List/save/run/resume/unschedule/delete saved workflows (agent steps)
  nimbus workflow export <name> --out <file> | import <file>   Sign a saved workflow, or import a signed one
                              (you approve the exact steps; query and write steps only)
  nimbus run <file>         Save + run workflow from JSON/YAML file
  nimbus extension …        Install/list/enable/disable/remove local extensions
  nimbus extension pack <dir> --out <file>  Pack a directory into the .tgz a registry publishes (no gateway)
  nimbus pack list|show|install|remove …  Role packs: curated settings layers (install is owner-approved)
  nimbus registry add|list|refresh|remove …  Pin and manage extension registries
  nimbus registry maintain …  Build a signed static extension registry (init/add/remove)
  nimbus trust status|refresh  What the Nimbus trust feed last said (revocations, takedowns)
  nimbus scaffold mcp <name>        Minimal, tested MCP server you can register with connector add --mcp
  nimbus scaffold extension <name> [--publisher <id>]  Installable extension (bundled MCP server) ready to sign and publish
  nimbus scaffold extension <name> --from-openapi <path|url> [--max-operations <n>]  The same, with one tool per OpenAPI 3 operation
  nimbus test [dir]         Extension manifest contract + bun test when a test script exists

CONFIG & DIAGNOSTICS
  nimbus config validate | list [--json] [--effective] | get [--effective] | set | edit | explain <path>
  nimbus profile create|list|switch|delete
  nimbus llm status [--json]   Every registered LLM route (provider/model) and its availability
  nimbus serve [--port 7474]   Start gateway with NIMBUS_HTTP_PORT (read-only HTTP sidecar)
  nimbus db verify | repair --yes | snapshot | snapshots list | backups list | restore <snap> --yes
  nimbus diag [--json] | diag slow-queries [--limit N] [--since 7d]
  nimbus tail [--filter sync] [--json]   Follow gateway events live — health, syncs, watchers,
                              extensions, HITL (follow-only, no backfill)
  nimbus notifications status|test [--json]   OS notification (toast) backend status; send one
                              fixed-text test toast ([notifications] enabled/content in nimbus.toml)
  nimbus approve add --workflow <name> --step <label|n> [--days N] [--max N] [--window "Mon-Fri 06:00-10:00 Europe/Berlin"]
  nimbus approve list|show|pause|resume|revoke [<id>] [--json]   Standing approval rules: approve a
                              recurring workflow write once, bound to the exact workflow; every
                              run it covers is recorded (nimbus audit standing [<rule>])
  nimbus schedule list [--json]   Scheduled workflows: next and last fire, and any run waiting for you
                              (set: nimbus workflow save <name> --file <path> --schedule "<cron>" [--tz <zone>];
                              clear: nimbus workflow unschedule <name>; continue a blocked run:
                              nimbus workflow resume <runId> [--discard])
  nimbus iac drift [--workdir <dir>] [--json] | nimbus iac drift --latest [--json]   Read-only Terraform drift check of your
                              approved workdirs: what changed outside Terraform (names, never values);
                              no prompt, no apply; opt-in schedule: [iac.drift] schedule in nimbus.toml
  nimbus iac accept-drift --workdir <dir> [--json]   Accept the drift into the Terraform state (needs a
                              terminal; you type iac/accept-drift <dir>; --yes and scripts are refused)
  nimbus captures [list|show|accept|reject|revoke|purge <id>] [--json]   Review what MCP clients
                              captured or proposed ([mcp_sink] in nimbus.toml); accept --all takes
                              every proposed decision/term/link after one prompt; purge deletes a
                              finished action's stored input; an action is approved with approvals
  nimbus agent install <claude-code|codex|cursor|vscode> [--scope user|project] [--dry-run] [--yes]
                              Write the Nimbus MCP server entry and steering rules into that
                              agent's own configuration; every change is shown first and written
                              only after you type yes. Steering is guidance, not a boundary
  nimbus agent status [--json]   Whether each installed agent kit is still as Nimbus wrote it
  nimbus approvals [list|show <id>|<id>|<id> --decline|--decline-all-from <label>] [--json]
                              Agent-proposed connector actions: list what waits, read what the agent
                              sent, and approve one in a single step at this terminal (a person
                              only: no --yes, no scripted consent)

Environment (optional):
  NIMBUS_GATEWAY_EXECUTABLE   Path to nimbus-gateway binary (overrides auto-detection)
  NIMBUS_GATEWAY_SOCKET       IPC socket/pipe path; honoured by BOTH the CLI and the gateway
  NIMBUS_CONFIG_DIR           Config directory (nimbus.toml); does NOT move the data directory
  OPENAI_API_KEY              OpenAI embeddings when nimbus.toml [embedding] provider = "openai"

Full reference: ${CLI_REFERENCE_URL}
`;

export function printHelp(): void {
  console.log(HELP_TEXT);
}
