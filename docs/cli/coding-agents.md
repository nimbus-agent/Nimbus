# Editors and coding agents

The MCP server that editors and coding agents talk to, what they may propose, and how you decide on it. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

## `nimbus mcp-server`

Expose the Nimbus local index to MCP-compatible editor AIs (Cursor, Claude Code, Copilot) as an MCP stdio server: 22 read-only tools, plus up to five opt-in write tools (`capture_note`, `propose_decision`, `propose_term`, `propose_link`, `propose_action`) and the read-only `describe_actions` and `capture_status`, each registered per `[mcp_sink] kinds` when the capture sink is enabled (`describe_actions` with the act door, as `propose_action`).

```bash
nimbus mcp-server            # print the MCP config block to paste into your editor (mcp.json)
nimbus mcp-server --stdio    # run the server over stdio (your editor launches this)
nimbus mcp-server --stdio --agent <name>   # the same, labelling what this agent captures or proposes
```

`--agent <name>` (1 to 32 lowercase letters, digits and hyphens, starting with a letter or digit, for example `--agent claude-code`) goes in the
agent's server entry. Captures and proposals from that server are then labelled `<name>` instead of the name the
agent declares, and `nimbus approvals` shows the label as `<name> (--agent)` rather than `<name> (declared)`. The
label is UNVERIFIED either way: any program that can start `nimbus mcp-server` can pass any name, and Nimbus decides
nothing by it. `--stdio` exits by itself once the editor closes stdin (it releases its gateway connection). A missing or malformed value, `--agent` given twice, or `--agent` without `--stdio` is a usage error
(exit code 2) and the server does not start.

The server speaks both MCP protocol eras on one process: a client of revision `2026-07-28` (no handshake) and a
client that opens with `initialize` (`2025-11-25`, `2025-06-18`, `2025-03-26` or `2024-11-05`) are listed the same
tools. A connection's first request decides which era it is in. A protocol version it does not serve is refused
with error `-32022` and the list of versions it does. A call to a tool that is not registered is a JSON-RPC
`-32602` error; arguments a tool's schema rejects come back as a tool error that starts
`Invalid arguments for tool <name>`. Tools are all it serves: no resources, prompts or HTTP transport.

The Gateway must be running (`nimbus start`). Twenty-two read-only tools are always registered; run
`nimbus mcp-server --help` for the live list, which is derived from the registry rather
than restated.

**Index and metrics (6, synchronous):** `searchIndex`, `getConnectorStatus`,
`getRecentIncidents`, `getRecentPullRequests`, `getRecentDeployments`, `getDoraMetrics`.

**Negation queries (3, synchronous):** `findPrsNotTouching`, `findDeploymentsWithoutIncident`,
`findPeopleWithoutReviews`.

**Why-lens probe (1, synchronous):** `peekWhy` — a sub-300 ms one-liner for a
`path[:line]` or symbol.

**Agent briefs (11, asynchronous):** `explainWhy`, `getCatchup`, `findExpert`,
`assessImpact`, `findConflicts`, `findDecisions`, `getGlossary`, `findOwners`,
`checkResourceUsage`, `getPeerContext`, `getTeamHuddle`. Each starts an `agents.*` run and returns the markdown
brief plus its typed findings once the matching `briefReady` notification arrives; the
wait is bounded at 60 s, overridable with `NIMBUS_MCP_TIMEOUT_MS`. `findConflicts`, `getPeerContext`,
`getTeamHuddle` and `checkResourceUsage` reach paired peers across the federation mesh, not just this machine.

Read results carry each item's `id` and an `agentAuthored` flag, so a client can pass an id
back as `relatesTo` and can tell a captured note from indexed source data.

**Hidden customer values.** The MCP server connects as `mcp`, not as your CLI, so every result it relays carries
stand-ins such as `<customer-email-1>`, `<customer-phone-1>` or `<customer-name-1>` in place of the customer
identifiers the [customer-data guard](./security.md#nimbus-guard) knows (invariant I67). A proposal that sends a stand-in back is
refused; `nimbus guard reveal <item-id>` shows one item's values to agents, wherever they appear, for a while. A
streamed reply reaches such a client a line at a time, so a value the model streams over several tokens is still hidden.

**Capture (up to 5, write, opt-in):** `capture_note { title, body, tags?, relatesTo? }` saves a note into
the local index (labelled agent-authored, searchable immediately via `searchIndex`, embedded
locally only). It is registered only when `[mcp_sink] enabled = true` and the org policy has not
turned `mcp_capture` off. **The decision is made once, when the MCP server process spawns:**
after enabling `[mcp_sink]` (and restarting the Gateway), restart the editor's MCP server so it
asks again. A Gateway that is down at spawn yields no capture tool, never a guessed one. Every
submit goes through a fixed-order gate (invariant `I28`) and may be refused with an
`ERR_CAPTURE_*` code (disabled, rate limited, invalid, unknown `relatesTo` item).

The three proposal tools are registered only for the kinds in `[mcp_sink] kinds`:
`propose_decision { statement, rationale?, alternatives?, decidedAt?, evidence? }`,
`propose_term { term, definition, synonyms? }` and
`propose_link { fromItemId, toItemId, relation, note? }` (relation is one of `relates_to`,
`fixes`, `caused_by`, `supersedes`, `documents`). A proposal is INERT: it is queued as
`proposed` and changes nothing in your index, searches or briefs until you run
`nimbus captures accept <id>`. The queue is bounded by `max_pending`.

`propose_action { actionType, input, summary }` proposes a connector action (post a message, create or update a
ticket, comment, create a draft, and so on); it is registered only when `[mcp_sink] kinds` lists `action` and the org policy has
not turned `mcp_action` off. `input` is the tool's arguments as a JSON object, `summary` is the agent's one-line
reason (shown to the owner marked unverified). The tool's description points to `describe_actions`, which lists the action types THIS machine accepts now: the ones its owner approved for outside agents by name
(`nimbus connector writes enable <service> --door agent`) and nothing else: since Phase 28 AD3b (a breaking release) the 47 types the
earlier door accepted with no approval are refused like any other type the owner has not approved, and the seven mail sends cannot be
approved for agents at all (an agent proposes a draft instead; drafts remain available). NOTHING is sent when it is called: the reply says the action has NOT run, that the
owner must approve it with `nimbus approvals <id>` at the prompt, and to poll `capture_status`. A type the owner did not approve
(any write, a Wave 4 write, a commit, an apply, a file, pipeline, cloud, deployment, incident or
data-platform write included) is refused with `ERR_CAPTURE_ACTION_NOT_PROPOSABLE`, a tool whose
definition changed since the owner approved it with `ERR_AGENT_TOOL_SUSPENDED`, and the confined ChatOps posts, the tribal KB
are refused on every basis. A tool of a user MCP server (`mcp_<id>.<tool>`) is proposable only when you approved that tool for agents by name (`nimbus connector writes enable mcp_<id> --door agent --approve <tool>`) and its definition is unchanged; an unapproved tool of a server registered `--model` is refused too (a `--model` grant is the model's, not an agent's). `describe_actions { actionTypes? }` (read-only, registered with `propose_action`) tells the agent what it may propose. With no arguments it lists each type this machine accepts now with its state (`approved`, `suspended` or `undescribed`; at most 200), its wave, whether the owner types a confirmation and whether Nimbus binds part of the input, and starts no connector. With `actionTypes` (1 to 10 types of at most 128 characters, across at most 3 services) it returns, for each approved type it can verify in that call, the same description and input schema Nimbus's own model is shown, with the fields Nimbus binds itself removed (never send them); a type that changed since you approved it is `suspended` (recorded once, as a submit would), one the connector does not list or cannot be listed now is `unavailable`, one that cannot be proposed now (not approved, not enabled, never offered, unknown) is `not_proposable` with the same text whatever the cause, so describe does not say why (a refused proposal does), and a tool of a user MCP server is described only when you approved it for agents by name and its definition is unchanged (the server's description, closer-escaped, and the rebuilt input schema). The tool proposes and dispatches nothing (`readOnlyHint`), but a call that names an approved type can start its connector (or, for a user MCP tool, that third-party server in its sandbox) and record a suspension. For a Terraform apply the description names the directories you approved, and for a Kubernetes write the context and namespace names. Describing an approved type can start its connector, is limited to four times `max_per_hour` calls an hour, and a described type can still have its input refused. The result is one text block of JSON (it is not wrapped as tool output: it goes to the agent). `capture_status { id }` reads the state of a capture by id (`proposed`, `executed`,
`failed`, `rejected`, `expired`, `accepted`, `live`, `revoked`), for a failed or rejected action a fixed `errorCode` when there is one, and, for an executed action, a short `https:` link when
the service returned one; never the payload. It is offered whenever any kind is enabled. Since Phase 28 AD2 it answers
only for captures submitted on the same gateway connection (any other id reads as not found, as an absent one does), so
a restarted MCP server or a reconnect cannot read its earlier ids; capture ids carry 128 random bits and one connection
holds at most 3 proposed actions.

`agents.preflight` is deliberately **not** exposed: it is the `I24` federated action path,
and triggers sandboxed execution on peers behind the owner's HITL gate. The only write
surface is the capture tools above. A connector action can be PROPOSED (`propose_action`) but never run by the agent: it runs only after the owner approves it with `nimbus approvals <id>` and answers the executor's HITL prompt.

Briefs served over MCP are recorded in the egress ledger (`I29`) — the adapter declares
`kind: "mcp"` on connect, so `nimbus prove` accounts for them.

## `nimbus approve`

Standing approval rules (Phase 10 SA3, invariant I55): approve a recurring workflow write ONCE, so it runs without a prompt, and only that write. A rule names one write step of one saved workflow at one content hash. Creating a rule is itself an approval that only you can give: `nimbus approve add` and `resume` refuse `--yes`, the gateway refuses an approval whose source is not a person answering the prompt (a scripted consent file or an old client does not count), the connection must be the owner's CLI on the local socket, and org policy must not have locked `standing_approvals` off. If the step has a `when` guard (see [`nimbus workflow save`](./workflows.md#nimbus-workflow-save-name---file-path)), the approval text carries a `Runs only when:` line, and a step whose guard can hold at a count of zero (for example `eq 0`, `lt`, `lte`) is refused: a failed sync looks the same, so that step always asks you.

```bash
nimbus approve add --workflow <name> --step <label|number> [--days 1-90] [--max 1-500] [--window "Mon-Fri 06:00-10:00 Europe/Berlin"]
nimbus approve add --from-suggestion <id> [--days 1-90] [--max 1-500] [--window "Mon-Fri 06:00-10:00 Europe/Berlin"]
nimbus approve list [--json]
nimbus approve dismiss <suggestion-id> [--json]
nimbus approve show <id> [--json]
nimbus approve pause <id> [--json]
nimbus approve resume <id>
nimbus approve revoke <id> [--json]
```

`add` reads the STORED workflow, finds the write step (by label, or 1-based number), and shows you the rule's exact text: the workflow name and the first 12 hex of its content hash, the step, the tool and action type, every input field as the constant you wrote or the declared query it comes from, the window, the expiry date and the ceiling. You approve it at the prompt; it prints the new rule id. You never give a scope, a hash or a tool: the rule is derived from the step, so it cannot be wider than the step. Only a wave 2 or 3 connector write can have a rule, and not a bound one, a typed-confirm one, a never-offered one (a mail send), or a type that is HITL only because org policy added it. `--days` is the lifetime (default 30, at most 90); `--max` is the ceiling on actions (default 100, at most 500); `--window` limits the rule to weekdays and a time of day in an IANA zone (it cannot cross midnight).

While a rule is live, each write of that step that is built by that exact workflow, started by you, with the values the rule names, runs with no prompt: it is recorded with status `standing_approved` and the rule and fire ids in the audit log and the egress ledger. Anything else asks as before: a different or edited workflow (its hash changes), a model-proposed write, a write from an MCP client, ChatOps or a peer, a different value, an expired, paused, revoked or used-up rule, a time outside the window, a recipient or content the model-door refusals reject. A rule does not cover runs nobody is watching (scheduled runs arrive with the scheduler).

`list` shows id, workflow, step, tool, uses against the ceiling, expiry, last-fired time and state (`live`, `paused`, `revoked`, `expired`, `exhausted`). `pause` and `revoke` narrow what runs unprompted, need no approval and are audited; `revoke` is final. `resume` widens again, so it asks you again. Every method is in the `standing` IPC namespace: forbidden over LAN, and the desktop may call `list`, `show`, `fires`, `pause`, `revoke`, `suggestions` and `dismissSuggestion` only (never `create` or `resume`).

**Suggestions (Phase 10 SA5).** When you have approved the same write step of the same workflow, unchanged, by hand at the prompt in `[standing] suggest_after` runs in a row (default 5), `nimbus approve list` adds a `Suggestions` section after the rules (id, workflow, step, how many runs in a row; `--json` adds a `suggestions` array). Only a run in which you were asked and approved every action of that step counts: a run answered with `--yes` or by a script, a run a standing rule already covered, a scheduled run and a run with nothing to ask change nothing, and a rejection by you resets the count to 0. A suggestion is only a note. `nimbus approve add --from-suggestion <id>` takes the workflow and step from it (naming them too is refused) and then asks you exactly as `add` does, with one more line at the top of the prompt, `Suggested after <n> approvals in a row`; it refuses `--yes` like `add`, and if the workflow was edited since it exits 1 with `ERR_SUGGESTION_STALE`. `nimbus approve dismiss <suggestion-id>` drops one, needs no approval and is audited; a dismissed suggestion does not return until the workflow's content changes. Set the threshold in `nimbus.toml`: `[standing] suggest_after = 5` (an integer 3 to 50, or `0` to turn learning off; a value outside that falls back to 5 with a warning). Learning is off under the `standing_approvals` org lockoff and on a demo install.

**Briefing data (Phase 10 MB1).** MB1 adds no command or flag. It adds one `nimbus.toml` key, `[briefing] snapshot_interval_minutes = 15` (an integer 5 to 240; a value outside that falls back to 15 and `nimbus config explain briefing.snapshot_interval_minutes` shows the fallback): how often the Jira, Linear and GitHub syncs may refresh their snapshot of your open work. `nimbus index rebody` clears the sync cursor of each service it re-syncs (`--service`, or every service that has recoverable rows, by body or by metadata version), so a Jira, Linear or GitHub snapshot is refreshed by a rebody run only when that service is part of the run; a service with nothing recoverable is left alone and keeps its interval. The briefing command and its other keys arrive with MB5.

**Calendar sync (Phase 10 MB2b).** MB2b adds no other command or flag. `nimbus connector auth google_calendar` runs its own Google consent for `https://www.googleapis.com/auth/calendar.readonly` (and, since connectors 0.20.0, `https://www.googleapis.com/auth/calendar` for the event writes; see connector writes) (so connecting Gmail or Drive never grants calendar access, and `nimbus connector auth google_calendar --help` prints the Google OAuth setup); once connected, the sync keeps each selected Google calendar (at most 20) for the window one day back to 30 days ahead, and the existing `outlook` connection keeps the same window of your mailbox calendar (a connection made before Outlook asked for `Calendars.Read` needs `nimbus connector auth outlook` again). `nimbus connector remove google_calendar` removes its credential like any connector.

**Exit codes:** `0` done, `1` the gateway refused (policy, not a person's answer, a bad request, a decline, a stale suggestion), `2` usage.

---

## `nimbus agent`

Connect a coding agent to Nimbus: write the Nimbus MCP server entry and steering rules into that agent's own
configuration, and check later that they are still there.

```bash
nimbus agent install <claude-code|codex|cursor|vscode> [--scope user|project] [--dry-run] [--yes]
nimbus agent uninstall <claude-code|codex|cursor|vscode> [--scope user|project] [--dry-run] [--yes]
nimbus agent status [--json]
```

**Steering is guidance in the agent's own harness. It is not a security boundary.** An agent with a shell can run
`nimbus approvals <id>` itself and approve its own proposals there; it can also
run any command its harness allows with the credentials already on the machine. The kits reduce accidents.

`install` prints every file it would create or change with a diff, and any command you must run yourself, then asks
you to type `yes`. `--dry-run` prints and stops. `--yes` skips the question (read a dry run first). With no terminal
and no `--yes` it refuses. What it writes, per kit:

| Kit | Default scope | `--scope user` | `--scope project` | Steering |
| --- | --- | --- | --- | --- |
| `claude-code` | user | `~/.claude/settings.json` (a `PreToolUse` hook and one deny rule per owner command); the server is a command you run, `claude mcp add --scope user nimbus -- nimbus mcp-server --stdio --agent claude-code` | `.mcp.json` and `settings.json` in the project's `.claude` folder | hook |
| `codex` | user | `~/.codex/config.toml`, `~/.codex/rules/nimbus.rules`, `~/.codex/AGENTS.md` | refused | rules |
| `cursor` | user | `~/.cursor/mcp.json` (no steering at user scope) | `.cursor/mcp.json` and `.cursor/rules/nimbus.mdc` | guidance only |
| `vscode` | project | `~/.copilot/mcp-config.json` (no steering at user scope) | `.vscode/mcp.json` and `copilot-instructions.md` in the project's `.github` folder | guidance only |

Rules it follows on every file: an existing file is copied to `<file>.nimbus-bak-<UTC time>` first; only a block
between two `nimbus agent kit` marker lines, or Nimbus's own keys in a JSON file, is changed (one exception: Cursor's
`nimbus.mdc` rules file is owned whole and rewritten on reinstall, so keep your own Cursor rules in another file); a file that is a
symbolic link, a JSON file that is not strict JSON (comments, a trailing comma) and a Codex config with its own
`[mcp_servers.nimbus]` table are refused, not rewritten; a file that changed after the plan was shown is not
written; a link at the file or at any directory between it and the scope's own tree is refused, when the plan is
made and again just before the write; `install` deletes nothing. User scope writes under the home directory, or under the
directory `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or `COPILOT_HOME` names when set (it must be absolute). Nimbus starts
no other vendor's program. It refuses to install from a source tree,
because an agent's configuration must not point at a checkout. `--scope project` needs the current directory to be
the root of a git repository.
The steering covers `gh pr merge`, `glab mr merge`, `terraform apply`, `kubectl apply`, `kubectl scale`,
`kubectl rollout restart` and `aws lambda invoke` (each pointed at the matching `propose_action` type; scale and
rollout restart for deployments only, since the door acts on nothing else) and tells
the agent never to run `nimbus approvals`, `nimbus connector writes`, `nimbus captures`, `nimbus guard allow`,
`nimbus guard reveal`, `nimbus guard show`, `nimbus guard uninstall`, `nimbus honeytoken`, `nimbus search`, `nimbus ask`,
`nimbus query`, `nimbus people` or `nimbus data export` (and that every `nimbus` command prints your unmasked data, so it reads only
through the Nimbus MCP tools). The Claude Code hook (`nimbus agent hook claude-code`, run by Claude Code, not by you)
denies those commands with the reason and makes no
decision about anything else; it fails open when it cannot read its input, and it does not treat a separator inside
quotes, or an escaped one, as the start of a new command.

`uninstall` is the mirror of `install` and removes only what a kit wrote: a block between the marker lines, and
only while its body still matches the hash its marker carries; the `nimbus` server entry when its arguments are the
kit's own; the kit's hook handler (a hook group that also holds your handlers keeps them); and the kit's deny rules
(a rule written exactly like one of the kit's is removed even if you had added it first, since install did not
record that). A block you edited by hand is REFUSED, not deleted: the whole command stops with the file named and
nothing changed; delete it yourself, or run `install` again to restore it and then `uninstall`. A server entry that
is not the kit's, and a Codex `[mcp_servers.nimbus]` table outside the block, are left. It prints every file with a
diff, copies each file to `<file>.nimbus-bak-<UTC time>` first, and asks you to type `yes` (`--yes` and `--dry-run`
behave as for `install`; with no terminal and no `--yes` it refuses). A file whose name is the kit's own
(`rules/nimbus.rules`, `.cursor/rules/nimbus.mdc`) that holds nothing else afterwards is deleted, its backup kept;
every other file stays, even when left empty or as `{}`. For Claude Code at user scope the server is a command you
run: `claude mcp remove --scope user nimbus`. Afterwards `nimbus agent status` reads the kit as not installed.

`status` reads the same files again and reports each part of each installed kit as `ok`, `drifted` (edited, or
written by an older Nimbus), `missing`, or `manual` (a command you ran yourself, which Nimbus cannot check). It also
prints the agent's version where it can read it without a shell, whether the gateway is running, and the limits
above. It never writes.

**Exit codes:** `install` and `uninstall`: `0` written, nothing to change, or a dry run; `1` refused, declined or a file could not
be written; `2` usage. `status`: `0` every installed kit is as written (a `manual` part never counts), or none is
installed; `1` an installed kit has a `drifted` or `missing` part, or a file Nimbus can no longer read as its own
(`cannot tell`, with the reason). Such a file for a kit with nothing else installed is not reported.

---

## `nimbus approvals`

The owner's queue of connector actions that outside MCP agents proposed (`propose_action`), and the one-step approval of one (Phase 28 AD2). These are owner commands: the gateway serves them only to a connection that declared `cli` or `ui`, so an editor agent, an undeclared client, HTTP and ChatOps are refused (`ERR_CAPTURE_FORBIDDEN_CLIENT`). Nothing here needs a model.

```bash
nimbus approvals [list] [--json]
nimbus approvals show <id> [--json]
nimbus approvals <id>
nimbus approvals <id> --decline [--json]
nimbus approvals --decline-all-from <label> [--json]
```

`list` shows, oldest first, each waiting proposal: id, the agent's declared label marked `unverified`, action type, wave (`type-to-confirm` where the write needs a typed confirmation), age, time to expiry and the agent's one-line summary. Every agent-supplied string is escaped by the gateway and stripped of control characters again by the CLI. `show <id>` prints what the agent SENT (the verbatim input, invisible characters as escapes); the typed preview and the target's current state appear only when you approve. `<id>` approves in ONE step: the gateway runs the proposal on this terminal's own connection, so the executor's approval prompt (the typed preview, the target's current state, `Requested by: an outside agent (unverified)` and the UNVERIFIED proposer block) is asked here, and for a Wave 4 write you type the confirmation text exactly. It prints one line, the same as `captures accept` on an action: `[ok] executed <type> (<link>)`, `[rejected] not executed: <reason>` (the reason is the gateway's, for example a before-state guard; a plain decline prints `you declined the approval`), or `[failed] <code>`; exit 0 only for `executed`.

Only a person can approve. `<id>` requires an interactive terminal on both stdin and stdout and checks it before it sends anything (without one it prints `nimbus approvals approve needs an interactive terminal for owner approval` and exits 2 with no request made). `--yes`, `-y` and `--script-consent-source` are usage errors (exit 2) and `NIMBUS_SCRIPT_CONSENT_SOURCE` is ignored here; the gateway also turns any answer that did not come from a person (`--yes`, a script, an old client that reports no source) into a decline. The TTY check is the CLI's own guard, not the gateway's; the gateway cannot see a terminal. `approve` has no `--json` form because the prompt owns stdout. `--decline` rejects one proposal and `--decline-all-from <label>` rejects every waiting proposal whose declared label equals `<label>` (a CLI loop over list and decline; a proposal that arrives mid-run is not declined; none matching exits 0 and says so; any failed decline exits 1). A decline needs no terminal.

A proposal an agent queued before Phase 28 AD3b for a type you never approved for agents by name stays in the queue until its time runs out, but approving it is refused (`ERR_CAPTURE_ACTION_NOT_PROPOSABLE`, it stays waiting); decline it with `--decline`, or approve the type first with `nimbus connector writes enable <service> --door agent`. A write you approved for agents by name can be approved only through `nimbus approvals <id>` or on the desktop app's Approvals page (only there with `[mcp_sink] approve_in = "desktop"`, which refuses the command); its prompt is the model door's own (typed preview, current state, diff or plan, and the text you must type for a Wave 4 write), and if its definition changed while the prompt was open your answer is overruled and nothing is sent. A proposal's agent can poll only its own captures (`capture_status`), at most 3 proposed actions wait per agent connection, and a queued proposal raises a count-only toast ("N agent proposals waiting"). `nimbus captures accept <id>` on an action is an alias of `nimbus approvals <id>`. Exit codes: `0` done, `1` refused, declined or failed, `2` usage.

---

## `nimbus captures`

Review what MCP clients have written into your index. These are owner commands: they refuse the
`mcp` client kind, so an editor agent cannot list, read or revoke captures.

```bash
nimbus captures [list] [--state live|proposed|accepted|rejected|revoked|executing|executed|failed|expired] [--kind note|decision|term|link|action] [--limit 1-200] [--json]
nimbus captures show <id> [--json]
nimbus captures accept <id> [--json]
nimbus captures accept --all [--kind decision|term|link] [--json]
nimbus captures reject <id> [--json]
nimbus captures revoke <id> [--json]
nimbus captures purge <id> [--json]
```

For an agent-proposed ACTION use [`nimbus approvals`](#nimbus-approvals): `captures accept <id>` on an action is a CLI alias that calls `approvals.approve`, so it is human-only too (`NIMBUS_SCRIPT_CONSENT_SOURCE` is ignored: the prompt is answered by you), while `accept` on a decision, term or link is unchanged. `accept` of a proposed ACTION (Phase 28 AD1) shows the executor's own approval prompt, the same one the model door shows: the typed preview, the target's current state where the row reads one (a ledgered read of the same connector, up to 5 seconds), `Requested by: an outside agent (unverified)`, and, last, the proposing client's name and the agent's summary, both labelled UNVERIFIED. It no longer shows the old "Agent-proposed action" header. Which actions can be proposed has not changed. `list` shows id, kind, state, title, client label and age; `--limit` caps the rows (1 to 200). `show` prints one capture in full, and for an accepted capture a native-status line: the decision, term or link it wrote is `owned` by the capture, `superseded` (something else took it over) or gone (`absent`). `accept` turns a `proposed` decision, term or link into a real decision record, glossary term or `captured_*` graph edge, labelled agent-authored; it refuses with `ERR_CAPTURE_SUPERSEDED` or `ERR_CAPTURE_LINK_UNRESOLVED` when the target has changed since the proposal. `reject` discards a proposal: it flips the capture state and appends a `capture.reject` audit row, but creates no native row and no indexed item; it works even when an org policy has switched the sink off. An accepted term is found by `nimbus query` through its capture item, and `nimbus query` tags capture cards "agent-authored". `revoke` also removes an accepted capture's decision, term or link, but only if the capture still owns it; `revoke`
deletes the note's item and embeddings and clears the record's payload (the row stays, as the
history of what was captured and when); it is idempotent, so a second revoke reports success and
writes no second audit row. **Accepting in a batch.** `nimbus captures accept --all` accepts every `proposed` decision, term and link (or one
kind, with `--kind`), at most 200 per run, oldest first; it says so when more are waiting. It REQUIRES an interactive
terminal and has no `--yes`: it lists each proposal (id, kind, client label, title, control characters stripped) and
asks once, `Accept these N proposal(s)? [y/N]`; any answer but `y`/`yes` accepts nothing and exits 1. Each proposal
then goes through the gateway's own `captures.accept`, with every per-capture check, and a refusal
(`ERR_CAPTURE_SUPERSEDED`, `ERR_CAPTURE_LINK_UNRESOLVED`, …) prints `[refused] <id>: …` without stopping the run. It
ends `Accepted K of N.` and exits 0 only when every one was accepted (an empty queue also exits 0). Actions are never
batched: `--kind action` is refused, and an action row is dropped even if the gateway returns one. With `--json`,
stdout carries one `{accepted, total, more, results}` object and the listing and question go to stderr.
**Accepting an action.** `nimbus captures accept <id>` on a `kind: action` capture REQUIRES an interactive terminal
(the executor's HITL prompt needs a human); without one it prints `nimbus captures accept requires an interactive
terminal (TTY) to approve an agent-proposed action.` and exits 1: it calls `captures.get` to learn the capture's kind,
but never `approvals.approve` or `captures.accept`. With a terminal it declares the `cli` kind and calls `approvals.approve` (the same path as `nimbus approvals <id>`). A `captures.get` that names no kind is refused the same way without a TTY. The check is
the CLI's own guard, not the gateway's. A connection that declared `mcp`, as the Nimbus MCP server does, can neither
accept nor answer an approval question; a local program that says it is the CLI can, which is within the local-owner
trust model. On a TTY it asks you to
approve the executor's own prompt (the typed preview where the write has one, otherwise the verbatim input, with agent-written strings and invisible characters shown escaped) and then prints one line:

| Outcome | Line | Exit |
| --- | --- | --- |
| executed | `[ok] executed <actionType> (<link or "the service gave no link">)` | 0 |
| you declined | `[rejected] not executed — you declined the approval` | 1 |
| failed, request may have left | `[failed] ERR_ACTION_TIMEOUT — the action may or may not have reached <service>` (every failure code except `ERR_ACTION_TOOL_NOT_FOUND`, including `ERR_ACTION_DISPATCH`, `ERR_ACTION_INTERRUPTED` and any code this CLI does not know) | 1 |
| failed, definitely not sent | `[failed] ERR_ACTION_TOOL_NOT_FOUND` | 1 |

Refusals before the prompt leave the capture `proposed`: `ERR_CAPTURE_DISABLED` (sink or `mcp_action` off),
`ERR_CAPTURE_STATE` (not `proposed`, or already swept to `expired`), `ERR_CAPTURE_ACTION_NOT_PROPOSABLE` (the type was re-classified since the proposal),
`ERR_CAPTURE_CONNECTOR_UNCONFIGURED` and `ERR_CAPTURE_ACTION_REFUSED` (since Phase 9.7 B1: the post now goes to a channel ChatOps listens on, or its text carries a broadcast mention or a GitLab quick action; since B2 also a GitLab scoped label, or a `linear.issue.update` that sets `assigneeId`, which the act door always refuses because it cannot read whether the issue is assigned; since B3r also a draft, page, note or markup file that loads remote content, and since B3w an `outlook.mail.send` whose HTML body loads remote content (an HTML body that loads none is allowed), or a Teams HTML message or a GitHub, GitLab or Linear Markdown body that does; the same check refuses such a proposal at submit). `ERR_CAPTURE_EXPIRED` (past its expiry, not yet swept; ask the agent to propose
again) is the exception: that refusal sweeps the row to `expired` (with a `capture.action.expire` audit row). The configured check treats a multi-key service as configured once any key is
set, so an accept can pass it and still end `[failed] ERR_ACTION_DISPATCH`. An action runs at most once and is never
retried. `reject` works on a proposed action without a TTY or capability; `revoke` refuses an action (`ERR_CAPTURE_STATE`), since an executed action cannot be undone.
**Retention.** Every finished action row (`rejected`, `expired`, `executed` or `failed`) is deleted 90 days after its
decision (`FINISHED_RETENTION_MS`, the same prune as a rejected proposal); until then it keeps the verbatim `input` it
was proposed with. A `proposed` or `executing` row is never pruned.
**Purging an action.** `nimbus captures purge <id>` deletes one finished action row, and the agent's input with it,
now rather than after 90 days, and prints `Purged <id>: the stored proposal and its input are deleted; the action it
ran is not undone.` It refuses (`ERR_CAPTURE_STATE`, exit 1) a `proposed` action (reject it first), an `executing` one,
and every non-action kind (use `revoke`). It needs no TTY and works with the sink switched off. It appends a
`capture.purge` audit row naming the capture, action type and prior state, never the payload. It cannot remove the
executor's own redacted audit row for the action, and an agent asking `capture_status` about a purged id is told it
does not exist.
`nimbus captures list` shows an action's remaining time, and `nimbus doctor` reports how many actions await review (and how many expire within an hour, pointing at `nimbus approvals`) and warns when the action queue is full. `--json` prints the raw gateway result.

Titles, bodies and client labels are agent-supplied: control
characters are stripped before printing. `nimbus doctor` prints a capture-sink line when the sink is on.

Config, all under `[mcp_sink]` in `nimbus.toml`, read at Gateway start:

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | Master switch. Off, `capture.submit` refuses and no tool is offered. |
| `kinds` | the four native kinds | Allowed capture kinds (`note`, `decision`, `term`, `link`, `action`). `action` is opt-in and is not in the default; each enabled kind registers its MCP tool. |
| `max_per_hour` | `30` | Accepted captures per rolling hour (1..1000). Attempts are limited at 4x this. |
| `max_pending` | `100` | Pending-proposal queue bound (1..10000). |
| `action_ttl_hours` | `24` | How long a proposed action waits before it expires (1..168). |
| `action_max_pending` | `10` | Bound on actions awaiting review (1..100), counted separately from `max_pending` so neither starves the other. |
| `approve_in` | `"anywhere"` | `"desktop"`: an agent's proposed action is approved only in the desktop app. `nimbus approvals <id>` and `nimbus captures accept <id>` are then refused for actions; reading and declining still work. An action too long for the app's ten dialog pages can then only be declined. |

`approve_in` only tightens: `"desktop"` in the base file or in the active profile holds whatever the other says (even where
`nimbus config explain` names the profile's value as the winner), and a config file that cannot be read counts as `"desktop"`.
It is read when the gateway starts, and `nimbus doctor` shows it. It stops an agent from approving its own proposal in a terminal. It
does not stop a program that edits `nimbus.toml` or imitates the app under your account.

Out-of-range values and unknown kinds refuse at config load, naming the key and the value; they are
never clamped. An org policy can switch the capability off with
`[policy.capabilities.ai_v2] mcp_capture = false`; the act door has its own switch, `mcp_action = false`, which freezes `propose_action` and the accept of an action while `reject` keeps working.
