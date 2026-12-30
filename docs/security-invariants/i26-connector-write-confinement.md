# I26 — every connector write executes only behind the local HITL gate; the federated invoke gate rejects them, and every connector tool that runs caller-directed code

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**One row table (2026-11-04, Phase 9.7 A1).** Three hand-kept lists used to say what a connector write
is: the two per-group modules (`warehouse-write-tools.ts`, `gitops-ml-write-tools.ts`) and the
`MIGRATED_WRITE_TOOL_IDS` set (`connector-write-tool-ids.ts`). All three are deleted. One row table,
`connectors/connector-writes/` (`types.ts`, one file per group and `index.ts`, which exports
`CONNECTOR_WRITE_ROWS`), now holds every connector write: 207 rows (88 at A1; 14 more from connectors 0.4.0, PR B-X; 11 more from connectors 0.6.0, PR C1; 2 more from connectors 0.8.0, PR D1, the two commit writes; 2 more from connectors 0.9.0, PR D2, the change-set discard and the Kubernetes manifest apply; 7 more from connectors 0.10.0, PR D3b, the deploy triggers and mobile release; 1 more, Phase 10 SA2, the Gmail thread archive; 1 more from connectors 0.16.0, the Terraform refresh-only apply; 1 more from connectors PR 106, the Bitbucket pull request comment; 10 more from connectors 0.19.0, the issue edits, label and assignee removes, the Jira assign, the Linear labels and the pull request review; 3 more from connectors 0.20.0, the Google Calendar event create, update and delete; 1 more from connectors 0.21.0, the Terraform init; 3 more from connectors 0.22.0, the Unleash toggle and the Split kill and restore; 4 more from connectors 0.25.0, the security triage writes; 10 more from connectors 0.28.0, the AWS cost writes; 6 more from connectors 0.29.0, the Azure cost writes; 7 more from connectors 0.30.1, the GCP cost writes; 3 more from connectors 0.31.0, the Vantage budget writes; 3 more from connectors 0.32.0, the Kubecost budget writes; 5 more from connectors 0.33.0, the CloudZero writes; 4 more from connectors 0.36.0, the Okta and FireHydrant writes, 11 more, the Datadog, CloudHealth and Flexera cost writes, 5 more from connectors 0.39.0, the monday.com writes, and 5 more from connectors 0.41.0, the Azure DevOps ticket writes), each `{ toolId, actionType,
transport, wave }`. 18 rows have `transport: "write"` (the credential-aware transport can dispatch
them; these are the former warehouse/BI and GitOps/ML rows, unchanged) and the rest have `transport: "mesh"`
(refused by the predicate, run only through the executor's mesh path behind the owner's HITL gate).
`CONNECTOR_WRITES`, `isConnectorWriteToolId`, `connectorWriteByActionType`, `connectorWriteRowByToolId` and
`connectorWriteRowByActionType` in `connector-write-registry.ts` are derived from the rows. The paragraphs
below that name `MIGRATED_WRITE_TOOL_IDS` describe how the list was kept before this change.
`connector-writes/manifest.generated.ts` lists every tool the installed `@nimbus-dev/connectors`
package registers as a write (the gate-confined ids are left out); `bun run
gen:connector-write-manifest` regenerates it. Until connectors 0.6.0 one row had `registeredAs: "read"`: `gdrive_file_trash`
(action type `google_drive.file.trash`), which upstream registered as a read although it PATCHes
`trashed: true`, so no registration scan could find it; no row has it now. Its action type is the only member of
`HITL_REQUIRED_BACKING` this change added.

**Extended (Part 2).** `isConnectorWriteToolId` now also consults `MIGRATED_WRITE_TOOL_IDS`
(`connectors/connector-write-tool-ids.ts`) — connector write tools routed through the standalone
consent kit that have NO gateway dispatch path. They are kept in a set rather than as
`ConnectorWrite` rows because that registry is a 1:1 `actionType` ↔ `toolId` map driving
`connector-write-dispatch.ts`, and inventing rows for unroutable tools would put fictional routing
into a real routing table. The predicate is about write-ness, not routability: a federated peer must
be rejected for naming one of these tool ids whether or not the gateway could have dispatched it.
The registry test asserts the set and the dispatchable rows never overlap.

**Kept in step with the connectors package (2026-10-05).** The predicate is a hand-maintained list,
and five mutating tools were on none of it: `aws_ec2_instance_stop`, `aws_ec2_instance_start`,
`slack_message_post_dm` and `teams_message_post_chat` were registered as plain READ tools in
`@nimbus-dev/connectors` 0.2.1 and moved to the consent kit's write registrar in 0.2.2, and
`gdrive_file_trash` still registers as a read in 0.2.2 although it PATCHes `trashed: true`. All
five are now in `MIGRATED_WRITE_TOOL_IDS`. `connectors/connector-write-sync.test.ts` keeps the list
honest from now on: it reads the INSTALLED connectors package as text (never importing it — the
gateway's only import from that package is `setConnectorMode`) and derives every tool id registered
through the write registrar, then fails on any `isConnectorWriteToolId` does not classify. The
derivation follows the registrar by DATA FLOW from `createWriteToolRegistrar` — aliases, kit
hand-offs, kit factories, and forwarders of any name — rather than by a `register*WriteTool` naming
convention, which 0.2.2 already breaks (`registerStatusTool`, `registerPipelineActionTool`,
`registerFeedbackTool`). It follows an exported registrar, forwarder, factory or shared kit through
every import shape that keeps its name: a named import, a member of a namespace or dynamic import
(`kit.registerStatusTool(...)`, or an alias of that member), and a destructuring, renamed or not.
Every identifier an id is read through — a loop's table, a string constant, a loop variable, a kit
option, a forwarded parameter — is read through the ONE binding of its name the use can see, taken
from a census of every way a file binds a name (each declarator, initialised or not, nested, rest
and array patterns included; function, arrow and method parameters; `catch` bindings; every form of
import; function, class, enum and namespace names), never a same-named binding another connector or
another function declares. A table or constant counts only as a `const` holding exactly an array or
string literal, and an imported table only as one its module declares once with `export const`. It
is fail-closed: a registration whose id it cannot resolve to a constant (including an identifier a
second visible binding may shadow, and a loop table imported from a module it does not read,
re-exported, or bound by a `let`), a registrar used as a value it does not follow (an aliased
import included), an unbound factory result, a registrar exported as
the DEFAULT, a namespace or dynamic import of a module that may export one used other than as
`m.member` (or destructured), a namespace re-export of such a module, a string literal spelling a
registrar's name (a computed access), an exported registrar no file names outside its declaration,
a `mutates:` literal no recognised registration consumes, and a file the comment stripper lost its
place in are each a violation that fails the test. It guards itself with a floor on the count, the
registration shapes the pinned package uses, and upstream's own signal: every connector whose
manifest declares `write`/`delete` in `hitlRequired` must yield a derived registration. Per-shape
fixtures (`connectors/testing/connector-write-fixtures.ts`) prove an unclassified write is reported
in every shape it follows, not only the shapes the installed version uses, and the scanner's own
tests prove each refused shape is refused. **Stated bound, three blind spots:** it sees write
REGISTRATIONS only, so a tool that mutates while registered as a read (`gdrive_file_trash` until connectors 0.6.0, none today)
is invisible to it and is classified by hand, as a `registeredAs: "read"` row; an object a registrar was handed off into,
then read by a NON-literal computed key (`regs[key](...)`) or by reflection (`Object.values(regs)`),
is not followed — the `mutates:` cross-check catches such a call only when it carries a `mutates:`
literal, which a positional forwarder's call does not; and a constant table MUTATED after its
declaration (`ACTIONS.push(...)`) is read as declared — the `mutates:` cross-check catches the push
only when the pushed element carries a `mutates:` literal. The binding census is a text scan that
over-approximates where each binding is visible, so it refuses some shadowing a type checker would
resolve rather than resolve any it cannot rule out. It also asserts that no write tool ends in a
verb `share.replay`'s read allowlist (`share/read-tool-registry.ts`) would run, since replay is the
other path that executes a tool id a caller names. The four comms writes whose literals static
rules confine to their own gates — `notion_kb_append` / `confluence_kb_append` (D19) and
`slack_chat_post` / `teams_chat_post` (D17) — used to be left out of the predicate on the theory that
those gates already confined them. They confine the DESTINATION only when the gateway itself calls
the tool (I25 / I23); a federated invoke carries the peer's own arguments, so a granted peer chose
the knowledge base or the channel. Each gate now exports its ids as a set
(`TRIBAL_KB_WRITE_TOOL_IDS`, `CHATOPS_POST_TOOL_IDS`) and the predicate refuses them through it
(`GATE_CONFINED_WRITE_TOOL_IDS`), so the literals stay where D17 / D19 put them and the guard has no
exception list: it derives these four like every other write.

**Matched in the form a federated session executes (2026-10-05).** A team-credentialed session
lists its tools through `@mastra/mcp`'s `MCPClient.listTools()`, which keys every tool
`<server>_<tool>` (`aws_aws_ec2_instance_stop`), and `withConnectorSession` looked the requested id
up in that map verbatim — so the namespaced key is the form a federated invoke executes, and the
bare id is not found. The predicate used to match bare ids only: it refused exactly the ids that
cannot run and passed the ones that can, for EVERY write, long-classified ones included. A probe
through the real invoke gate, the real predicate, the real `withConnectorSession` lookup and a real
`MCPClient` refused `tableau_datasource_refresh` and executed `tableau_tableau_datasource_refresh`
behind a grant. `isConnectorWriteToolId` now also matches any `_`-delimited suffix of the id, so every
server key is covered (`github_actions_gha_run_trigger` included); it tests only suffixes no longer
than the longest write id, so a hostile id costs time linear in its length rather than quadratic.
`test/integration/connectors/write-tool-namespacing.integration.test.ts` pins the key scheme on REAL
connector processes listed through a real `MCPClient`: every key is `<server>_<tool>`, and the
namespaced form always gets the bare id's verdict, in both directions. **A bound of that date, since lifted** (see I22, "A bare tool id
resolves only on its caller's own server"): the same namespacing meant a bare id was NOT FOUND
wherever the gateway looked a tool up verbatim in an
`MCPClient`-keyed map — a separate, fail-closed defect (the call errored and nothing ran), not fixed
then, whose unit tests faked bare-keyed tool maps. Its callers, each confirmed against real connector
processes listed through a real `MCPClient` (`notion_notion_kb_append`, `snowflake_snowflake_list`
and `stripe_stripe_search` present, the bare ids absent): through `withConnectorSession`, the
connector-write transport (personal, `connectors/connector-write-transport.ts`, and
team-credentialed, the `localOpInvokeCtx` spawn in `platform/assemble/team-credentials.ts`), the team list drain
(`teamvault/team-tool-invoke.ts` `drainTeamListSession`) and the PERSONAL warehouse/BI list drain
(`connectors/warehouse-sync-transport.ts` `realPersonalDrain`, which every personal-credential
Snowflake, Tableau, Looker, Power BI, Monte Carlo and Bigeye sync goes through); and, through the
mesh dispatcher, the tribal KB capture (`tribal/tribal-write-gate.ts` sets a bare `mcpToolId`, which
`connectors/registry.ts` looked up verbatim in the mesh's `<server>_<tool>`-keyed map, so an
owner-approved capture failed with "Tool not found"). The federated invoke path itself executes only
the namespaced key, so `nimbus team vault grant` / `nimbus team invoke` must name the
`<server>_<tool>` key (`stripe_stripe_search`, not `stripe_search`); `docs/cli/team.md` now says
so, in place of an example that could never run. Matching both forms keeps I26 correct whichever
way the lookup is fixed.

**Code-executing connector tools are refused too (2026-10-05).** The write predicate classifies by
write-ness, and two READ registrations escaped it while letting the caller decide what code runs on
the anchor: `iac_terraform_plan` and `iac_pulumi_preview` each handed a caller-supplied
`workingDirectory` to terraform or pulumi. Planning a Terraform configuration loads it and runs its
provider plugins and any `external` data source program; a Pulumi preview runs the stack program.
(The Pulumi preview is gone since connectors 0.40.0, and the plan is a prepare tool now.)
`iac` is team-invokable (its team-vault key is `iac.enabled`), so a peer granted either id — in the
namespaced form that executes, `iac_iac_terraform_plan` — could have had the anchor evaluate code at
a path of its choosing, with no owner approval of that code. That is worse than a write, and it is
what the federation already refuses elsewhere: the one federated path that runs a command on the
owner's machine, `federation.preflight` (I24), takes the command from local config only, behind the
owner's HITL. `answerFederatedInvoke` now also calls `ctx.isCodeExecutionForbiddenToolId`, wired to
`isConnectorCodeExecutionToolId` over `CONNECTOR_CODE_EXECUTION_TOOL_IDS`
(`connectors/connector-code-execution-tool-ids.ts`) and matched bare and namespaced by the same
`matchesBareOrNamespacedToolId` (`connectors/namespaced-tool-id.ts`) the write predicate now
delegates to, so the two cannot match by different rules. The check runs right after the write
check and before identity, the grant, quorum and the run; it audits `code_execution_forbidden` and
returns the same opaque `no_grant`. Unlike the write predicate, the ctx field is REQUIRED, so no
federated invoke ctx can be built without it. The list also names the other iac tools that evaluate
the same directory (such as `iac_terraform_apply`, `iac_terraform_destroy`, `iac_pulumi_up`): the write check
refuses them first, so they audit `write_forbidden`, but their code-execution classification no
longer depends on the write list. **Why I26, not I19 or I24:** the enforcement point is I26's — the
tool-id refusal at the top of `answerFederatedInvoke`, wired in `federation-rpc.ts` and pinned by
D20 — and it reuses I26's namespaced matching and sync-guard approach. I19 governs credential
custody, which this does not touch, since the refusal comes before any secret is read. I24 is the
precedent for the principle but names a different gate (`preflight-gate.ts`) and static rule (D18).
`connectors/connector-code-execution-sync.test.ts` keeps the list honest against the INSTALLED
package. Every listed id must still be registered there, so a rename cannot leave the list naming
nothing. Every connector whose source can start a process or evaluate code must appear in its
review: `connectors/testing/connector-process-spawns.ts` derives that set from the source text,
following relative imports to a fixed point (eleven connectors and 42 tools in both 0.2.1 and 0.2.2).
Each such tool must be refused as code execution, refused as a write, or reviewed as a read whose
caller values cannot select code. The review that places a read in that last bucket is **platform-aware**:
a caller value is safe only if it never reaches a CLI that `cmd.exe` would re-parse.

**The `az` / `gcloud` reads are refused too — the Windows `.cmd` door (2026-10-05).** Judging a read
safe because "the caller picks a RESOURCE but never the code" is POSIX-only reasoning. On Windows,
spawning a bare command name resolves it through `PATHEXT`, and `az` (Azure CLI) and `gcloud`
(Google Cloud SDK) install as `.cmd` / batch wrappers; a batch target runs through `cmd.exe`, which
RE-PARSES the reconstructed command line, so a flag VALUE or an `isSafeCliArg`-guarded positional
carrying a `cmd` metacharacter (`"`, `&`, `|`, `%`) escapes its slot and runs an arbitrary command —
`shared/safe-cli-arg.ts`'s `isSafeCliArg` rejects only a leading `-` and control characters, not
those. So a federated peer (or an untrusted share, below) granted an `az` / `gcloud`-backed read
could run a command on a Windows anchor, the same class the iac refusal closes, through a tool the
sweep had called safe and the shipped docs had affirmed. `WINDOWS_CLI_ARG_INJECTION_TOOL_IDS` now
refuses every read, except the later Azure and GCP cost REST reads, of the four `.cmd`-backed connectors — `azure`, `gcp`, `cloud-logging`,
`vertex-ai` — at connector-read granularity, so a later argv change inside one cannot silently
reopen the vector. (`bigquery` is `gcloud`-backed too, but its only spawn is
`gcloud auth print-access-token` with no caller input and its tools are REST, so no caller value
reaches a CLI argv; its reads stay reviewed.) The two Azure reads on the list (`azure_app_service_list`,
`azure_aks_node_pool_get`) call Azure's REST API since connectors 0.39.1 and put no caller value into an
argv. They stay refused: opening a read to a peer, to a share file or to a model's before-read is the
owner's decision, not a side effect of a connectors bump. The reads that REMAIN reviewed (the later Azure and GCP cost REST reads aside) are backed by `aws` or
`kubectl`, which install as native `.exe` on Windows — no `cmd.exe` re-parse — and pass caller
values only as flag values or `isSafeCliArg`-guarded positionals. **Stated residual:** that native-`.exe`
basis is the one assumption the `aws` / `kubectl` reviews rest on; were such a CLI resolved to a
`.cmd` wrapper, the same reasoning would move its reads into the refusal. The durable fix is
upstream (reject `cmd` metacharacters for a value handed to a `.cmd` CLI, or spawn it shell-safe);
the gate refusal does not wait on it.

**The same ids are refused at the `share.replay` door.** Replay is the other path a caller names
tools through — an untrusted share file, which can arrive via `federation.shareForward` — run against
the owner's own credentialed mesh. It gates by a NAME-based read-verb allowlist (`share/read-tool-registry.ts`),
and dropping the `preview` verb closed that door for `iac_pulumi_preview`, while that tool existed; but the `az` / `gcloud`
reads end in `list` / `get` / `search`, verbs hundreds of genuine reads carry, so the verb cannot be
dropped. `isReadOnlyToolId` therefore EXCLUDES any `isConnectorCodeExecutionToolId` id by explicit
id whatever its verb, so these reads are unreplayable exactly as the federated gate refuses them
(kept in step by the same sync guard).

`isReadOnlyToolId` also refuses every connector write id (from the row table in `connectors/connector-writes/index.ts`), bare or `<server>_<tool>`, before the read-verb check, so a write whose name ends in a read verb is never replayable from a share file (2026-11-05, Phase 9.7 PR A5a). No real write id ends in a read verb today, so the "every row id is refused" test is a regression guard; the test that can fail injects a synthetic one (`fx_report_export`) through the `writeIds` parameter (`share/read-tool-registry.test.ts`).

A connector that gains the capability, or a new
tool in one that has it, fails the guard until someone classifies it. The wire test now lists real
`iac`, `azure` and `gcp` processes beside the others: each namespaced key gets its bare id's verdict,
exactly the iac code-executing ids and the `azure` / `gcp` reads among them (four since D1, which added `azure_aks_node_pool_get` and `gcp_gke_workload_get`) are refused as code execution,
and the source census derives what the real `aws`, `kubernetes`, `iac`, `azure` and `gcp` processes
list. **Stated
bounds:** the iac connector's own I15 sandbox (no network, no granted paths) narrows what such a run
could read, platform by platform, and the refusal does not lean on it. The census recognises the
capability by name, so reflection and a third-party package that spawns internally are outside it —
it does now follow a member-form dynamic loader (`module.require(x)`, `import.meta.require(x)`), which
its bare-`require(x)` pattern's lookbehind had skipped, following a literal specifier and flagging a
computed one. A read was reviewed against the argv it builds today, so a connectors bump that changes
a reviewed read's arguments without adding a tool is not flagged — this is why the `az` / `gcloud`
refusal is at connector-read granularity rather than per-tool. And the local owner's own paths do not
consult the list.

**Statement:** Every connector write action — all rows of `CONNECTOR_WRITE_ROWS` (warehouse/BI, GitOps/ML, messaging, tickets, knowledge, mail and calendar, files, VCS and CI, incident, cloud infrastructure), not only the two groups that had their own modules before 2026-11-04 — executes ONLY behind the LOCAL owner's executor HITL gate (I2): every row's action type is a member of `HITL_REQUIRED_BACKING`. The federated peer invoke gate (`answerFederatedInvoke`) is fail-closed against any write-classified tool id via the injected `isWriteForbiddenToolId` predicate (`isConnectorWriteOrPrepareToolId`, the union of `isConnectorWriteToolId` and the prepare-tool classification `isPrepareToolId`, composed in `connectors/connector-write-registry.ts`): a peer's `federation.invoke` for a connector write, or for a PREPARE-class tool (`github_commit_prepare`, `gitlab_commit_prepare`: connector reads of a repository's files at a branch head the caller names, which a bound write runs only inside its own prepare step), is rejected with a `write_forbidden` audit decision before any connector dispatch, so a teammate can never trigger a connector write over the wire. The same gate is fail-closed against any connector tool that runs caller-directed code on the anchor, write or read, via the REQUIRED `isCodeExecutionForbiddenToolId` predicate (`isConnectorCodeExecutionToolId`): the request is rejected with a `code_execution_forbidden` audit decision before identity, the grant, quorum and the run, so a teammate can never choose what code the anchor evaluates. The write tool ids themselves are confined, in this repo, to the row table (`connectors/connector-writes/`) and the gateway transport, dispatch, iac-runner routing and code-execution classification sites. Static **D20**.

**Wired at:**

- `packages/gateway/src/connectors/connector-writes/` — the row table: `index.ts` exports `CONNECTOR_WRITE_ROWS` (rows built by `row(toolId, actionType, transport, wave, registeredAs?)`, in one file per group), `types.ts` defines `ConnectorWriteRow`, and `manifest.generated.ts` is the generated list of what the installed connectors package registers. Kept in sync with `HITL_REQUIRED_BACKING` in `engine/executor/hitl-required.ts` (asserted in `rows.test.ts`).
- `packages/gateway/src/connectors/connector-write-registry.ts` — derived from the rows: `CONNECTOR_WRITES` (the 18 `transport: "write"` rows), `connectorWriteRowByToolId`, the `isConnectorWriteToolId(toolId)` predicate (a bare write id, or any `_`-delimited suffix of the id, i.e. the `<server>_<tool>` key a federated session executes), and `connectorWriteByActionType(type)`. The predicate also covers `GATE_CONFINED_WRITE_TOOL_IDS`: `TRIBAL_KB_WRITE_TOOL_IDS` from `tribal/tribal-write-gate.ts` and `CHATOPS_POST_TOOL_IDS` from `chatops/transport/connector-post.ts`, imported as sets so their D19 / D17 literals stay in those files.
- `packages/gateway/src/engine/executor/hitl-required.ts` — every connector write `actionType` is a member of `HITL_REQUIRED_BACKING` (I2), so the local executor gate always fires before connector dispatch.
- `packages/gateway/src/connectors/connector-code-execution-tool-ids.ts` — `CONNECTOR_CODE_EXECUTION_TOOL_IDS`, the union of two documented subsets: `DIRECTORY_EVALUATION_TOOL_IDS` (iac tools that evaluate code at a caller-named path: `iac_terraform_plan` and the other iac plan, show, init and write tools) and `WINDOWS_CLI_ARG_INJECTION_TOOL_IDS` (every read, except the Azure and GCP cost REST reads, of the `az` / `gcloud`-backed `azure` / `gcp` / `cloud-logging` / `vertex-ai` connectors, whose caller value reaches a `.cmd` wrapper's argv on Windows, or for the two Azure reads did until connectors 0.39.1; D1 added the AKS node pool and GKE workload reads, and the owner ruling of 2026-11-07 is that such a read cannot back a model write's before-read, since it runs before the owner approves, so the three Azure and Cloud Run rows that would need one are not offered). Both are refused by the `isConnectorCodeExecutionToolId(toolId)` predicate, bare or any `_`-delimited suffix. Both predicates match through `connectors/namespaced-tool-id.ts` `matchesBareOrNamespacedToolId`, one implementation with one cost bound.
- `packages/gateway/src/share/read-tool-registry.ts` `isReadOnlyToolId` — excludes any `isConnectorCodeExecutionToolId` id by explicit id, so a `.cmd`-backed read whose verb is `list` / `get` / `search` is never replayable from an untrusted share, closing the second caller-names-a-tool door the same way the gate closes the federated one.
- `packages/gateway/src/ipc/federation-rpc.ts` `"federation.invoke"` — injects `isWriteForbiddenToolId: isConnectorWriteOrPrepareToolId` and `isCodeExecutionForbiddenToolId: isConnectorCodeExecutionToolId` into the `answerFederatedInvoke` ctx, so the gate rejects connector writes, prepare-class tools and code-executing connector tools asked for by a peer. Until D1c (2026-11-08) the first was `isConnectorWriteToolId`, and a prepare tool is neither a write id nor a read verb, so a peer holding a team-vault grant for `github_commit_prepare` could have read repository files with the team credential.
- `packages/gateway/src/federation/invoke-gate.ts` `answerFederatedInvoke()` — consults `ctx.isWriteForbiddenToolId?.(q.toolId)`, then `ctx.isCodeExecutionForbiddenToolId(q.toolId)` (a REQUIRED `InvokeGateCtx` field), both before identity, the grant, quorum and the run; on a match it records a `write_forbidden` or `code_execution_forbidden` audit decision and returns the opaque `no_grant` without invoking the tool.
- Enforced statically by **D20** in `scripts/structure-audit/check-nimbus-invariants.ts` — any file outside the five allowed sites (excluding `.test.ts`) that references a connector write tool id causes `audit:invariants` to exit 1 (`D20-connector-write`). The id regex is DERIVED from `CONNECTOR_WRITE_ROWS`, so a new row is confined the moment it lands and there is no hand-spelled list to forget; before 2026-11-04 it was a hand-spelled list of the 18 transport ids, so the other 70 were unconfined. The allowed sites are `connectors/connector-writes/` (a directory prefix), `connector-write-transport.ts`, `connector-write-dispatch.ts`, `connector-code-execution-tool-ids.ts` and `lazy-mesh/iac-runner.ts` (`proposable-actions.ts`, the act door's routing table, was one until AD3b deleted it). The gate-confined ids stay confined by D17 / D19. Additionally `invoke-gate.ts` must CALL `isWriteForbiddenToolId` (`D20-invoke-gate-predicate`) and `isCodeExecutionForbiddenToolId` (`D20-invoke-gate-code-execution`) or the check fails. Until 2026-10-05 the write rule accepted the name alone, which the `InvokeGateCtx` field declaration supplies, so deleting the call passed it.
- Runtime test in `packages/gateway/src/security-invariants/i26-connector-write-confinement.test.ts` — the `I26` describe block: for every row id, its `<server>_<tool>` form and the four gate-confined ids (reached only through `CHATOPS_POST_TOOL_IDS` and `TRIBAL_KB_WRITE_TOOL_IDS`), `answerFederatedInvoke` over a store that GRANTS that exact id returns `no_grant`, never calls the run and writes exactly one `teamvault.invoke.write_forbidden` audit row; the gate source has no `egress` identifier, pinning that a refused federated write is audit-only and appends no egress row (nothing leaves the machine); federation-rpc wires `isWriteForbiddenToolId`/`isConnectorWriteOrPrepareToolId` (a regex pin, not a substring) and `isCodeExecutionForbiddenToolId`/`isConnectorCodeExecutionToolId`, a second test refuses every prepare id, bare and `<server>_<tool>`, with the same `no_grant` and one `write_forbidden` row and no run (red-proved by reverting the composition), the invoke gate consults the write predicate and emits `write_forbidden`, it calls the code-execution predicate before identity, the grant, quorum and the run and emits `code_execution_forbidden`, the code-execution field is required, every row's action type is HITL-gated, plus a `D20` presence assertion. `ipc/federation-rpc-invoke.test.ts` runs the same refusal through the real `federation.invoke` handler for each prepare id in both spellings. A functional rejection of a GitOps write id via the real `isConnectorWriteToolId` lives in `federation/invoke-gate.test.ts`, as does one per reclassified tool and per code-executing iac read in both forms, each first proving the grant would answer it so the refusal is the predicate's alone, plus the ordering case (refused with no entry and no grant while identity, quorum and the run are never consulted).
- Sync guard in `packages/gateway/src/connectors/connector-write-sync.test.ts` — every write the installed connectors package registers is classified, bare and namespaced (see above); the derivation lives in `connectors/testing/connector-write-registrations/` (re-exported by `connectors/testing/connector-write-registrations.ts`), with its own tests beside it.
- Row table tests in `packages/gateway/src/connectors/connector-writes/rows.test.ts` — 207 rows with unique tool ids, every row's action type in the HITL frozen set, the 18 write-transport rows unchanged, action types unique, and every row refused by `isConnectorWriteToolId` bare and namespaced (including every id the predicate refused before the table existed).
- Manifest tests in `packages/gateway/src/connectors/connector-writes/manifest.sync.test.ts` — the committed manifest equals what the generator produces from the installed package; every registered write has a row; every row not marked `registeredAs: "read"` names a registered write; every `registeredAs: "read"` row is still registered as a read; a literal `mutates` agrees with the row; no gate-confined id is spelled in the generated file.
- Sync guard in `packages/gateway/src/connectors/connector-code-execution-sync.test.ts` — every listed code-executing id is still registered, and every tool of every connector that can start a process or evaluate code is refused or reviewed (see above), with every CLI-backed read of the four `az` / `gcloud`-backed connectors refused so none stays answerable to a peer; the census lives in `connectors/testing/connector-process-spawns.ts`, with per-shape tests beside it. The `az` / `gcloud` reads being refused at the `share.replay` door too is pinned in `share/read-tool-registry.test.ts`.
- Wire contract in `packages/gateway/test/integration/connectors/write-tool-namespacing.integration.test.ts` — real connector processes listed through a real `MCPClient`: every key is `<server>_<tool>` and gets its bare id's verdict under both predicates, exactly the iac code-executing keys and the four listed `az` / `gcloud` reads are refused as code execution, and the process census matches what real `aws`, `kubernetes`, `iac`, `azure` and `gcp` processes list. The namespaced and bounded-cost matching is unit-tested in `connectors/connector-write-registry.test.ts`, `connectors/connector-code-execution-tool-ids.test.ts` and `connectors/namespaced-tool-id.test.ts`, and each reclassified id, the four gate-confined comms writes, `tableau_datasource_refresh`, two of the iac plan tools and the `azure` / `gcp` `.cmd`-backed reads are refused in both forms at the gate in `federation/invoke-gate.test.ts`.

**How to comply, preview:** give a new row a preview template (`withPreview` in its group file) so the owner sees the target and every input field in the approval prompt; a row with no template falls back to the raw details. Do not give a row in `PROPOSABLE_WRITE_TOOLS` a template without extending `ipc/capture-rpc.ts` `provenanceConsent`, which replaces the executor prompt for a proposed action; `rows.test.ts` fails if you do.

**Anti-pattern:** exposing a connector write over `federation.invoke` without the predicate; calling a connector write tool id from anywhere but the five D20 sites and the connector definitions; adding a connector write action type to a connector without adding it to `HITL_REQUIRED_BACKING` + a row in the table; keeping a second list of write ids beside the rows; checking a federated tool id against bare ids only (a session executes `<server>_<tool>`); leaving a write out of the predicate because a static rule confines its literal (that rule confines the gateway's own calls, not a peer's); treating a tool as safe to federate because it mutates nothing, when it hands a caller-supplied path or program to something that evaluates it; judging a read safe because its caller value is "only a flag value" without checking what runs the command — on Windows a value handed to an `az` / `gcloud` (`.cmd`) CLI is re-parsed by `cmd.exe` and can break out of its argument.

**How to comply:** add a row in the matching group file under `connectors/connector-writes/` and its action type to `HITL_REQUIRED_BACKING` (hand-written in `engine/executor/hitl-required.ts`), then run `bun run gen:connector-write-manifest` and commit the result; route every connector write through the local executor gate; pass `isWriteForbiddenToolId: isConnectorWriteOrPrepareToolId` and `isCodeExecutionForbiddenToolId: isConnectorCodeExecutionToolId` to any federated invoke ctx; never name a write tool id outside the allow-listed sites; give every write the connectors package registers a row, or, when a static rule confines its literal, a set its gate exports — since the manifest test fails on any it finds unclassified; and classify every tool of a connector that can start a process — into `CONNECTOR_CODE_EXECUTION_TOOL_IDS` when the caller can choose what it runs, otherwise into the code-execution sync guard's review — since that guard fails on any it finds unclassified; and make that classification platform-aware: a read backed by a CLI that installs as a `.cmd` / batch wrapper on Windows (`az`, `gcloud`) belongs in `WINDOWS_CLI_ARG_INJECTION_TOOL_IDS` the moment a caller value can reach its argv, because `cmd.exe` re-parses it.
