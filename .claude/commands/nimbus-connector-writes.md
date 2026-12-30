---
name: nimbus-connector-writes
description: >
  Phase 9.7 connector writes — the one write-row table (`packages/gateway/src/connectors/connector-writes/`,
  `CONNECTOR_WRITE_ROWS`, the generated `manifest.generated.ts`), waves 2–4, and every door that reaches a row:
  the owner's opt-in `nimbus connector writes enable|disable|status` (V83 enablement, V84 approved tool ids, V85
  iac grants, V86 k8s grants), the model door (invariant `I53`, static `D39`; `engine/connector-write-agent-tools.ts`,
  `model-write-source.ts`, `model-write-refusals.ts`), before-state readers and guards (`D40`, `engine/before-state.ts`),
  Wave 4 type-to-confirm (`D41`, `confirm.ts`, `requestConfirmedApproval`), bound writes with a gateway-run prepare step
  (`I54`, `D42`/`D43`: the two commits, the iac rows, the Kubernetes apply), `MODEL_NEVER_OFFERED_TOOL_IDS`, the
  reversibility table, and federation refusal (`I26`). Use when adding or changing a write row, giving a row a preview,
  before-state, confirm text, guard or bound step, making a write model-offerable, touching `connector writes` CLI or its
  IPC (`connector.writesEnable|Disable|Status`), a `*.before.read` / `*.write.prepare` action, or asking why a write is
  refused, not offered, shows no `Before:` block, or fails the manifest/row sync tests. Agent-door (MCP) reach of the same
  rows is in `nimbus-mcp-sink`.
---

# Nimbus connector writes (Phase 9.7: I53 / I54 / D39–D43)

## Why This Skill Exists

A connector write is the one place Nimbus changes a remote system. Every write is one row in ONE table, runs only behind
the local owner's HITL gate (I2, I26), is refused over federation, and reaches the model (or an outside agent) only through
the same executor with a typed preview, a before-state and, for Wave 4, a typed confirmation. The table, not code
scattered across doors, decides what is offerable. Counts drift: derive them from `CONNECTOR_WRITE_ROWS`, never copy a number.

## The row table

| Piece | Where |
|---|---|
| Row type (`ConnectorWriteRow`: `toolId`, `actionType`, `transport`, `wave` 2/3/4, `preview`, `before`, `confirm`, `bound`, `refuse`, `reversibility`) | `connectors/connector-writes/types/row-types.ts`, exported by `types.ts` |
| The table: one file per family, concatenated and passed through `applyReversibility` | `connector-writes/index.ts` (`messaging.ts`, `tickets.ts`, `knowledge.ts`, `mail-calendar.ts`, `files.ts`, `vcs-ci.ts`, `incident.ts`, `flags.ts`, `cloud-infra.ts`, `deploy-mobile.ts`, `warehouse-bi.ts`, `gitops-ml.ts`) |
| Builders that attach one facet each | `withPreview`, `withBefore`, `withConfirm`, `withBound`, `withRefusal` (`types/*-declaration.ts`, exported by `types.ts`) |
| Generated manifest of every write tool the installed `@nimbus-dev/connectors` registers | `manifest.generated.ts` (`bun run gen:connector-write-manifest`, script `scripts/gen-connector-write-manifest.ts`); tied to the table and to the package by `manifest.sync.test.ts` and `rows.test.ts` |
| Lookups (`isConnectorWriteToolId`, `isConnectorWriteOrPrepareToolId`, `connectorWriteByActionType`) | `connectors/connector-write-registry.ts` |
| Dispatch (credential-aware `write` transport vs `mesh`) | `connectors/connector-write-dispatch.ts`, `connector-write-transport.ts`, `connectors/registry.ts` |

Waves: 2 (messaging, comments, issues, drafts, pages, calendar/Drive creates), 3 (moves, PR/incident, flags, branch/PR/MR create and update),
4 (merges, deploys, pipelines, infra, Kubernetes, deletes; typed confirmation on every door). A tool the connector
registers as a read but that mutates carries `registeredAs: "read"`. Gate-confined ids (ChatOps D17, tribal KB D19) are
left out of the manifest.

## The owner's opt-in (the model door's switch)

`nimbus connector writes enable <service> [--wave 2|3|4]` (default 3; Wave 4 needs `--wave 4`), `disable <service>`,
`status [--json]`; backed by CLI-only, LAN-forbidden `connector.writesEnable|writesDisable|writesStatus`, not on the Tauri
allowlist. OFF for every connector. Enabling asks the owner at the terminal (human answer only) and stores, per service, a wave
and the tool ids the prompt listed as offerable (V84 `approved_tool_ids`): the model is offered only those, so an older
opt-in offers nothing new until re-run. Store: `connector-writes/enablement-store.ts` (V83 `connector_write_enablement`; the
handler `ipc/connector-rpc-handlers/model-writes-grants.ts`; prompt text `enable-prompt.ts`). `enable iac` also takes
`--workdir/--cloud/--region/--net` (V85 `iac-grants.ts`); `enable kubernetes --grant <ns>@<context>` (V86 `k8s-grants.ts`);
`enable <service> --door agent [--approve ...]` is the agent door's list (V97, see `nimbus-mcp-sink`). `enable` is itself a
HITL type (`connector.writes.enable`, never delegable, I20); a signed org policy `connector_write_model_access = false`
refuses it (`ERR_CONNECTOR_WRITES_POLICY`). The Obsidian append's approval is also the sandbox write grant (I15).

## The model door (I53, D39)

A write reaches the model only on the local owner's non-demo `cli`/`ui` turn (`CONNECTOR_WRITE_OFFER_BY_KIND`), for a service
enabled up to the row's wave, a tool approved by name, policy allowing it, and `isModelOfferableRow(row)`
(`connector-writes/model-offerable.ts`): never a row in `MODEL_NEVER_OFFERED_REASONS`/`MODEL_NEVER_OFFERED_TOOL_IDS` (the seven
mail sends, the Bitbucket merge, owner-only iac rows, the four Azure and Google Cloud rows whose reads are code-execution class, the pod delete, the cost creates, the CloudHealth anomaly feedback, the Okta and
FireHydrant writes; add a row there
WITH a reason); otherwise a typed `preview`, and for wave 4 also (`before` or `bound`) and a `confirm` target.

- Builder: ONLY `engine/connector-write-agent-tools.ts` builds model tools from the write table (D39); source:
  `connector-writes/model-write-source.ts` (`enabledAndOfferable`, `createModelWriteToolSource`); wired in `engine/run-ask.ts`.
- Every call is an `origin: "model"` action through an executor built WITHOUT delegation: `buildModelWriteExecutor` and
  `buildAgentWriteExecutor` are one private maker, `newDoorExecutor` (`engine/run-ask.ts`), so the model door and the MCP act door cannot drift.
  Re-checked per call; a decline returns a fixed result (`DECLINED_RESULT_TEXT`); a connector write tool runs only under its own action type (I3).
- Destination refusals (`connector-writes/model-write-refusals.ts`, `modelWriteRefusal`, run before any prompt on BOTH the
  model and the agent door): a ChatOps channel/DM, broadcast mentions, GitLab quick actions and scoped labels, remote content in
  draft/page/note/markup bodies (`remote-content.ts`), calendar zone and iCloud control characters, `null` optionals,
  the tribal KB (`knowledge.ts`), the commit path/credential rules (`commit-paths.ts`), deploy rules (`deploy-refusals.ts`), Kubernetes RBAC/privileged kinds. A refusal returns `{ refused }`; nothing is prompted.
- `[personalization]` `hide_tools`/`tool_order` apply after the offer and can only remove or reorder (`engine/personalization.ts`).

## Before-state readers and guards (D40)

A row's `before` reader (`BeforeStateReader`, `before-reader.ts`, `before-select.ts`) reads the target's current state for the
prompt's `Before:` block. Runner: `engine/before-state.ts` `createBeforeStateRunner`, as one or two `<service>.before.read` actions
through the same gate (audited, I29-ledgered, refused rather than prompted if approval would be needed), resolved by the
dispatcher only to a READ of the same connector, 5 s together (`BEFORE_STATE_TIMEOUT_MS`), shown to the owner only, never to the model.
A reader may carry a `guard` that refuses the write inside the gate before any prompt, fail closed. A Wave 4 model write whose
state cannot be read is refused (`WAVE4_BEFORE_REFUSAL`). Readers are grouped by family (`gitops-readers.ts`, `cloud-readers.ts`, `deploy-readers.ts`, `delete-readers.ts`, `vcs-ci-readers.ts`).
D40: the `.before.read` literal only in `engine/before-state.ts` and `connectors/registry.ts`; `createBeforeStateRunner` only in `run-ask.ts`'s door, workflow, remediation and security triage makers.
`captures` on a reader supply the values a reversible row's inverse needs (see Reversibility).

## Wave 4 type-to-confirm (D41, I20)

Every Wave 4 write, on EVERY door, is approved only by the owner TYPING its confirm text, `<service>/<rendered template>`
(`connector-writes/confirm.ts` `renderConfirmText`, `confirm-template.ts`). ONE place compares it: `engine/executor.ts`
(`requestConfirmedApproval`, never `requestApproval`); channels carry the text and never judge it. `--yes` and scripted consent deny it; a channel that
cannot collect text denies it (ChatOps uses a Slack modal / Teams card input, D0c, resource owner only). Phase order in
`resolveHitlApproval`: `captureBeforePhase` → `preflightPhase` → `preparePhase` → `renderConfirmPhase` → `approvalPhase`.
A delegate's Wave 4 approval counts only with typed text equal to the confirm text. Confirm templates constrain a field only by
the literal text that follows it; secrets are never a placeholder. `engine/executor-confirm.test.ts` pins the behaviour.

## Bound writes and prepare steps (I54, D42, D43)

A row declaring `bound` is dispatched only with values its own gate-run prepare step produced and the gateway injected:
`preparePhase` runs the row's `<service>.write.prepare` read (a member of `PREPARE_TOOL_IDS`, `prepare-tools.ts`) through the
executor's own gate (`engine/prepare-step.ts`: `runPrepareStep`, `injectBoundFields`, `boundInputRefusal`), after the
before-state and before the confirm text. A caller-supplied bound field is refused before any read; the audit row carries SHA-256s, never file text.
Rows: the two commits (`commit-bound.ts`, `commit-limits.ts`, `diff.ts`: the gateway renders the unified diff itself, in full or refuses),
Terraform apply/destroy/refresh-only and CloudFormation deploy (`iac-bound.ts`, `iac-plan-preview.ts`, `iac-grants.ts`; six per-run sandbox profiles built only in `connectors/lazy-mesh/iac-runner.ts`, D43; the unbound Terraform init has its own `init` profile),
Kubernetes apply (`k8s-bound.ts`, `k8s-manifest.ts` and its folder; settled by `engine/k8s-settle.ts`, D42(h)).
A Terraform settle appends a `Cost context` Prepared field (`connectors/iac-cost-field.ts`, `finops/iac-cost-context.ts`): the owner's cost history, never a delta, never part of the hashed plan text.
Pulumi apply carries `refuse`. `ChatOps` cannot approve a bound commit. Terraform drift check is the one other prepare caller (`checkTerraformDrift`, D42(i)).

## Reversibility

Declared in ONE table, `connector-writes/reversibility.ts` (`applyReversibility`, `checkReversibilityTable`): `reversible` needs a
`before` reader whose `captures` supply the inverse's inputs and a per-row test; `irreversible` carries a reason; absent = `unknown`.
Used by the incident engine's remediation (see `nimbus-incident-engine`).

## Checklist: adding or changing a write row

1. Bump/verify the `@nimbus-dev/connectors` pin; run `bun run gen:connector-write-manifest`; the tool id must be the bare id the connector registers.
2. Add the row in the family file with `wave`, `actionType` (a HITL type; new types join the frozen set in `engine/executor/hitl-required.ts`, I2).
3. Typed `preview` (`withPreview`; `preview.ts`); mark secret-ish fields so `isSensitiveFieldName` hides them.
4. Wave 4: a `before` reader or `bound` step AND `withConfirm`; otherwise `isModelOfferableRow` is false.
5. Destinations/free text: put a new refusal in the module of `model-write-refusals/` that looks for the same kind of thing (or in a sibling helper) and call it in its place in the order that `model-write-refusals.ts` keeps, and extend the `*.sync.test.ts` scans instead of a door-specific check.
6. Reversibility entry if it can be undone; otherwise declare irreversible with a reason.
7. Never offered? add to `MODEL_NEVER_OFFERED_REASONS` (the model door; also closes standing rules, I55) or `AGENT_DOOR_NEVER_OFFERED_REASONS` (the outside-agent door only, as for the four security triage rows: the model door and an owner's standing rule still reach them). Federation never sees it (`isConnectorWriteOrPrepareToolId`, `federation/invoke-gate.ts`).
8. Tests: `rows.test.ts`, `manifest.sync.test.ts`, the family template test, `confirm-rows.test.ts`, `packages/gateway/src/security-invariants/i53-model-write-door.test.ts` (+ `i54-bound-write.test.ts` for bound).
9. Docs in the same PR: `docs/cli/connector-writes.md`, `docs/SECURITY-INVARIANTS.md` counts, `docs/roadmap.md`, `CLAUDE.md`/`GEMINI.md`; agent-door effect: `nimbus-mcp-sink`.

**Security incident writes (Phase 12 Wave 3).** `connector-writes/security-response.ts`: Okta suspend/unsuspend (Wave 4) and FireHydrant resolve/close (Wave 3). All four are never offered, which also closes workflow steps and standing rules, so a row like that needs an owner door of its own: here `security.respond` (`nimbus security respond`). For a budget create or the CloudHealth anomaly feedback it is `cost.ownerWrite` (`nimbus cost budget create`, `nimbus cost anomaly answer`): a new vendor's create joins `BUDGET_CREATE_TYPES` in `ipc/cost-owner-write-rpc.ts`, or its census test fails.

**monday.com (connectors 0.39.0).** `connector-writes/monday-rows.ts` holds five Wave 2 rows, `monday-readers.ts` their readers. A reader may declare `pin`: its read is then mandatory, and `ToolExecutor` reads again after the answer and refuses on any difference (`engine/pinned-state.ts`; the three column writes). For a service that compares a revision itself as it writes, the reader also declares `pinAs`: the pin goes into that whole-number input field after the approval (`withPinnedField`, once, in `dispatchBoundPhase`), nothing is read again, a caller that brings the field is refused, and no door offers it (`gatewayFields`). The connector's write tools are dispatched through `connectors/monday-dispatch.ts`, which counts their API calls and turns an unconfirmed column write into an error.

**Azure DevOps (connectors 0.41.0).** `connector-writes/azure-devops-rows.ts` holds five Wave 2 rows, `azure-devops-readers.ts` their readers, `azure-devops-reversibility.ts` the inverses. The three changes declare `pinAs: "revision"`: the executor puts the value its prompt was made from into the call (`engine/pinned-state.ts`), a caller that names the field is refused (`engine/gateway-fields.ts`), and the service refuses another revision. `connectors/azure-devops-dispatch.ts` runs only the rows' own tools and turns an unconfirmed change into an error (`connectors/confirmed-write.ts`). The child holds the project list of `[azure_devops]`; `lazy-mesh/connector-spawns/azure-devops.ts` replaces it when the list changes.

**Security triage (Phase 12 slice 5).** `connector-writes/security.ts` holds the four rows (`semgrep.finding.triage`, `sonarqube.issue.transition`, `sonarqube.hotspot.change_status`, `gitguardian.incident.set_status`), `SECURITY_TRIAGE_TARGETS` / `securityTriageTarget(service, type)` (indexed finding → row and input) and `connectorWriteRowByActionType`; `security-reversibility.ts` the inverses and the mirrored reason enums. The owner door is `security.triage` (`ipc/security-triage-rpc.ts`, `security/triage/{resolve-finding,triage-verbs}.ts`) through `buildSecurityTriageExecutor` (`engine/run-ask.ts`, late-bound by `platform/security-triage-executor-slot.ts`). AC4 end to end: `security-invariants/x-security-triage-ac4.test.ts`.

**AWS cost (connectors 0.28.0).** `connector-writes/aws-cost-rows.ts` holds the ten rows (nine Wave 4 on a whole-name or whole-ARN confirm; the tag update Wave 3, with no confirm since its only input is a list); `aws-cost-readers.ts` the readers (a list read picks its target from ONE first page, by ARN or key, and throws when it is not there); `aws-cost-reversibility.ts` the inverses (captures are JSON, `none` when unrestorable). The three creates are in `MODEL_NEVER_OFFERED_REASONS`, and have no reversibility entry because a create has no before reader. Fixtures: `connectors/testing/aws-cost-fixtures.ts`.

**Azure cost (connectors 0.29.0).** `connector-writes/azure-cost-rows.ts` holds the six rows: the budget create, update and delete are Wave 4 on a typed confirm on the budget NAME only (the target shows `{scope}/{name}`; the name is typed), the three Advisor rows (dismiss, postpone, reactivate) Wave 3 with no confirm; `azure-cost-readers.ts` the readers (`azure_budget_get` by scope and name, `azure_advisor_recommendation_get` by ARM id: one GET by id, so no first-page limit and no charge); `azure-cost-reversibility.ts` the inverses (a budget update is undone from the old limit, period and end date, never when it replaced the alerts; a dismiss or postpone is undone by a reactivate only from status `New`, because a reactivate deletes EVERY suppression; a reactivate is undone by a dismiss only from `Dismissed`). The budget create is in `MODEL_NEVER_OFFERED_REASONS` and has no reversibility entry. The five azure cost READS are ARM REST, not `az`, so the code-execution guard reviews them as reads (`AZURE_REST_READS` in `connector-code-execution-sync.test.ts`, which also checks that no cost module starts a process with a caller value); that is what lets them back a before-state. Fixtures: `connectors/testing/azure-cost-fixtures.ts`.

**GCP cost (connectors 0.30.1).** `connector-writes/gcp-cost-rows.ts` holds the seven rows: the budget create, update and delete are Wave 4 (an update or delete confirmed on the WHOLE resource name `billingAccounts/<account>/budgets/<id>`, the create on its display name, since Google assigns the name), the four Recommender marks (claimed, succeeded, failed, dismissed) Wave 3 with no confirm; `gcp-cost-readers.ts` the readers (`gcp_budget_get` and `gcp_recommendation_get`, one GET by name; a recommendation is matched from `/locations/` on, since Recommender returns the project number where a write may name the id); `gcp-cost-reversibility.ts` the inverses (a budget update is undone from the old display name and limit, never when it set thresholds or channels, named another currency, or moved a last-period budget to a fixed limit; the delete and the marks are irreversible). The budget create is in `MODEL_NEVER_OFFERED_REASONS` and has no reversibility entry. The Azure and GCP modules share `cost-saving-text.ts` and `cost-captures.ts`. The five gcp cost READS are Google REST, not `gcloud`, so the code-execution guard reviews them as reads (`REST_READS` in `connector-code-execution-sync.test.ts`). The spawn adds `GCP_COST_HOSTS` (`lazy-mesh/phase3-cloud.ts`). Fixtures: `connectors/testing/gcp-cost-fixtures.ts`.

**Vantage budgets (connectors 0.31.0).** `connector-writes/vantage-cost-rows.ts` holds the three rows, all Wave 4: an update or delete confirmed on the WHOLE budget token (`bdgt_…`), the create on its name, since Vantage issues the token only once the budget exists. Vantage calls its ids tokens, so `budgetToken` fails `isSensitiveFieldName`; `IDENTIFIER_PLACEHOLDERS` (`confirm-template.ts`) exempts exactly that field on exactly those two rows, keyed by tool id, and nothing else. `vantage-cost-readers.ts` is the reader (`vantage_budget_get`, one GET by token, matched on `token`: the reply's `name` is the display name); `vantage-cost-reversibility.ts` the inverse (an update is undone from the old name, cost report and periods, an open end passed back as `null`; none when the budget had no cost report, an old period has no amount, or the periods overflow the 512-character capture; the delete is irreversible). The create is in `MODEL_NEVER_OFFERED_REASONS` and has no reversibility entry. Vantage starts no process, so `connector-code-execution-sync.test.ts` does not apply. Fixtures: `connectors/testing/vantage-cost-fixtures.ts`.

**Kubecost budgets (connectors 0.32.0).** `connector-writes/kubecost-cost-rows.ts` holds the three rows, set up the same as Vantage (owner ruling 2026-12-22), all Wave 4: an update or delete confirmed on the WHOLE budget id (the connector takes it only as `[A-Za-z0-9_-]{1,128}`), the create on its name, since Kubecost issues the id only once the budget exists. `budgetId` passes `isSensitiveFieldName`, so no `IDENTIFIER_PLACEHOLDERS` entry. `kubecost-cost-readers.ts` is the reader (`kubecost_budget_get`, which reads the whole list and returns the entry with that id, matched on `id`: the reply's `name` is the display name; alert actions show as recipient COUNTS, which is all the connector returns); `kubecost-cost-reversibility.ts` the inverse (an update is undone from the old name, `values`, interval (`period`), `intervalDay` and spend limit (`limit`), the old reset day always sent with an old interval; none when a changed field's old value would not pass the update's schema: a null or fractional limit, an interval other than weekly or monthly, a missing or out-of-range reset day, empty or over-long workloads; `budgetType` and `actions` are never restored; the delete is irreversible). The create is in `MODEL_NEVER_OFFERED_REASONS` and has no reversibility entry. Kubecost starts no process, so `connector-code-execution-sync.test.ts` does not apply; the writes reach only the one owner-stored host the spawn already had. Fixtures: `connectors/testing/kubecost-cost-fixtures.ts`.

**Datadog, CloudHealth and Flexera cost writes (connectors 0.36.0).** `connector-writes/{datadog,cloudhealth,flexera}-cost.ts`, one module per vendor with its rows, readers and inverses (owner rulings 2026-12-23): the nine budget rows as CloudZero's (Wave 4, the whole id typed, creates on the name and in `MODEL_NEVER_OFFERED_REASONS`), `flexera_recommendation_update` Wave 3, offered and undone by itself, `cloudhealth_cost_anomaly_feedback_update` Wave 3, irreversible and never offered. `cost-budget-writes.ts` builds a budget reader from a vendor's own facts; `cost-amounts.ts` matches a call's amounts to the stored ones by the vendor's key, shows old and new, and builds the inverse from the captured old amounts in the call's own order. A new vendor whose budget has amounts by month and group supplies the function that reads one entry. An amount is called new only when the reply is whole. Tests run against the INSTALLED connector over a budget in memory (`connectors/testing/installed-cost-connectors.ts`): add a vendor there rather than hand-writing its replies. CloudHealth and Flexera also have a gateway sync; the spawn (`lazy-mesh/phase3-finops.ts`) reuses its Vault keys. Flexera's sandbox names the stored region's hosts only, so the other regions are `declared at spawn` in `connector-host-gaps.json`.

**CloudZero (connectors 0.33.0, a new connector, tools only: no syncable).** `connector-writes/cloudzero-cost-rows.ts` holds the five rows (owner rulings 2026-12-22): the budget create, update and delete set up as Vantage and Kubecost (Wave 4; an update or delete confirmed on the WHOLE budget id, which the connector takes only as `[A-Za-z0-9_.:-]{1,128}` and never `.`/`..`; the create on its name, no reader, in `MODEL_NEVER_OFFERED_REASONS`); `cloudzero_insight_update` and `cloudzero_recommendation_update` Wave 3 with no confirm, as the Azure Advisor and GCP marks. `budgetId` passes `isSensitiveFieldName`, so no `IDENTIFIER_PLACEHOLDERS` entry. `cloudzero-cost-readers.ts` holds the three readers (`cloudzero_budget_get`, `cloudzero_insight_get`, `cloudzero_recommendation_get`, one GET by id each, matched on `id`; an update's months and alerts are shown laid over the stored ones, as the connector lays them). `cloudzero-cost-reversibility.ts` holds the inverses: a budget update is undone by the same tool from the old name, view and the old value of each month and percent it gave, none when it added a month or percent (the update never removes one), an old amount is not a whole number from 1 to 1e12, or the values overflow a capture; a status change is undone by the same tool with the status read before (the same-tool inverse shape the budget updates use), when that status is one the tool takes; the budget delete is irreversible. CloudZero starts no process; the spawn (`phase3AddCloudzeroMcp`, `lazy-mesh/phase3-finops.ts`) is sandboxed to `api.cloudzero.com`, with `cloudzero.api_key` and the optional `cloudzero.test_key`. Fixtures: `connectors/testing/cloudzero-cost-fixtures.ts`.

## Pitfalls

- Counts in prose go stale; derive from the table. A new row can silently change the agent door's accepted set (it follows the table plus the owner's list).
- Offerable is not enabled: a row is offered only after the owner's approval by name.
- A before-read must be a READ of the same connector; `_latest` readers are not read verbs and need `EXTRA_READ_TOOL_IDS`.
- Do not extract a gate check into a helper to appease Sonar (I35 lesson): split by phase, keep order readable.
- Static rules scan text: dynamically composed identifiers evade them; behaviour tests are authoritative.
