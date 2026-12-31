# Local Database Schema Reference

The SQLite tables that back the local index, audit log, sync state, embeddings, and extension registry. This is **reference material** — extracted from [`architecture.md`](./architecture.md) so the architecture narrative stays focused on the system's shape rather than every column. Read it when you need exact column names, or when authoring a migration (pair with the [`nimbus-db-migrations`](../.claude/commands/nimbus-db-migrations.md) skill).

> **Canonical migration list:** `packages/gateway/src/index/migrations/step-table.ts` holds the authoritative `INDEXED_SCHEMA_STEPS` array, which `runner.ts` beside it applies — each step pairs a `migrateIndexedV<N>ToV<M>` function with the SQL constants imported from sibling `packages/gateway/src/index/` `*-v<N>-sql.ts` files. The runner wraps each step in a single transaction, writes a pre-migration backup to `<dataDir>/backups/pre-migration-V<N>-<timestamp>.db`, records success in the `_schema_migrations` ledger, and rolls back on a thrown migration. **Latest applied migration: V126** (`CURRENT_SCHEMA_VERSION` in `packages/gateway/src/index/local-index.ts`). V91–V97, V100–V102, V107–V116 and V118–V126 have a section of their own on the page of their topic, and V98, V99, V105 and V106 stand with the table they change; V86–V90, V103, V104 and V117 are documented only in their `*-v<N>-sql.ts` files. Notes on V31 to V85: [version-notes.md](./schema/version-notes.md). Migrations are append-only and forward-only — no `down()` function. See [`.claude/commands/nimbus-db-migrations.md`](../.claude/commands/nimbus-db-migrations.md) for the authoring contract (numbering, batched backfill, FTS5 / vec0 cautions).
>
> The SQL on these pages is the **shape**, not a snapshot of every column. Phase 6+ tables will land as new migrations and new item types — `dora_metric` (Phase 19), `posture_finding` / `security_incident` (Phase 12; `security_finding` landed in V116 and `sbom_artifact` in V122), `llm_trace` / `ml_model` / `vector_index` / `ai_spend_event` (Phase 13). See [`roadmap.md` § Planned](./roadmap.md#planned) for the phase index.

## Pages

| Page | What it holds |
| --- | --- |
| [items and search](./schema/items-and-search.md) | the index itself, full-text and vector search, item history, pull request files, lineage |
| [sync and connectors](./schema/sync-and-connectors.md) | sync state, connector health, user MCP servers, the opt-in for writes |
| [audit and egress](./schema/audit-and-egress.md) | the audit log, tool calls, the egress ledger |
| [sessions, models and workflows](./schema/sessions-models-and-workflows.md) | local models, sub-tasks, workflow runs and imports, session titles, episodic memory |
| [team](./schema/team.md) | federation, the team vault, delegation, org policy, erasure, repeated questions |
| [sharing and capture](./schema/sharing-and-capture.md) | shares, forwarded shares, what an outside agent submits |
| [knowledge](./schema/knowledge.md) | glossary, decisions, pre-mortem themes, source catch-up |
| [local compute](./schema/local-compute.md) | computer use, fleets, generated tools |
| [briefings and incidents](./schema/briefings-and-incidents.md) | open work, the morning briefing, on-call push, incident records and proposals |
| [extensions](./schema/extensions.md) | installed extensions, run grants, registries, trust, observed network use |
| [cost](./schema/cost.md) | cost lines |
| [security](./schema/security.md) | findings, the customer-data guard, decoys, supply chain, access review, identity events |
| [notes on V31 to V85](./schema/version-notes.md) | what each of these versions changed and why, newest first |

A new table goes on the page of its topic, under a heading with its name or in a `## V<N>` section, and into the list below.

## Tables

| Table | Page | |
| --- | --- | --- |
| `_meta` | [briefings-and-incidents.md](./schema/briefings-and-incidents.md#v96--alert-sources-deploy-edge-types-and-the-one-shot-regraph-marker-phase-10-ic2-2026-11-12) | added columns or rows only |
| `access_attachment` | [security.md](./schema/security.md#v123--access-review-phase-12-wave-4-2026-12-23) |  |
| `access_entry` | [security.md](./schema/security.md#v123--access-review-phase-12-wave-4-2026-12-23) |  |
| `access_policy` | [security.md](./schema/security.md#v123--access-review-phase-12-wave-4-2026-12-23) |  |
| `access_principal` | [security.md](./schema/security.md#v123--access-review-phase-12-wave-4-2026-12-23) |  |
| `access_run` | [security.md](./schema/security.md#v123--access-review-phase-12-wave-4-2026-12-23) |  |
| `access_subject` | [security.md](./schema/security.md#v123--access-review-phase-12-wave-4-2026-12-23) |  |
| `access_use` | [security.md](./schema/security.md#v123--access-review-phase-12-wave-4-2026-12-23) |  |
| `api_endpoint` | [items-and-search.md](./schema/items-and-search.md#api_endpoint) |  |
| `audit_log` | [audit-and-egress.md](./schema/audit-and-egress.md#audit_log) |  |
| `briefing_run` | [briefings-and-incidents.md](./schema/briefings-and-incidents.md#v93--morning-briefing-runs-and-deadline-notices-phase-10-mb5-2026-11-12) |  |
| `builtin_registry_state` | [extensions.md](./schema/extensions.md#connector_migration-builtin_registry_state) |  |
| `capture` | [sharing-and-capture.md](./schema/sharing-and-capture.md#capture) |  |
| `chat_read_marker` | [briefings-and-incidents.md](./schema/briefings-and-incidents.md#v92--slack-read-markers-phase-10-mb4-2026-11-11) |  |
| `connector_call_budget` | [sync-and-connectors.md](./schema/sync-and-connectors.md#v125--the-mondaycom-call-budget-2026-12-26) |  |
| `connector_health_history` | [sync-and-connectors.md](./schema/sync-and-connectors.md#connector_health_history) |  |
| `connector_migration` | [extensions.md](./schema/extensions.md#connector_migration-builtin_registry_state) |  |
| `connector_write_enablement` | [sync-and-connectors.md](./schema/sync-and-connectors.md#connector_write_enablement) |  |
| `cost_import` | [cost.md](./schema/cost.md#v109--cost-lines-phase-7-the-cost-pack-2026-11-26) |  |
| `cost_line` | [cost.md](./schema/cost.md#v109--cost-lines-phase-7-the-cost-pack-2026-11-26) |  |
| `cu_action` | [local-compute.md](./schema/local-compute.md#cu_action) |  |
| `cu_session` | [local-compute.md](./schema/local-compute.md#cu_session) |  |
| `deadline_notice` | [briefings-and-incidents.md](./schema/briefings-and-incidents.md#v93--morning-briefing-runs-and-deadline-notices-phase-10-mb5-2026-11-12) |  |
| `decision_evidence` | [knowledge.md](./schema/knowledge.md#decision_evidence) |  |
| `decision_pass_state` | [knowledge.md](./schema/knowledge.md#decision_pass_state) |  |
| `decision_record` | [knowledge.md](./schema/knowledge.md#decision_record) |  |
| `egress_ledger` | [audit-and-egress.md](./schema/audit-and-egress.md#egress_ledger) |  |
| `embedding_chunk` | [items-and-search.md](./schema/items-and-search.md#vec_items_384-vec_items_1536) | named in a comment only |
| `episodic_memory` | [sessions-models-and-workflows.md](./schema/sessions-models-and-workflows.md#v107--long-term-episodic-memory-phase-10-owner-ruling-or-s4-mem-i61-2026-11-23) |  |
| `episodic_pending_turn` | [sessions-models-and-workflows.md](./schema/sessions-models-and-workflows.md#v107--long-term-episodic-memory-phase-10-owner-ruling-or-s4-mem-i61-2026-11-23) |  |
| `extension` | [extensions.md](./schema/extensions.md#extension) |  |
| `extension_dependency` | [extensions.md](./schema/extensions.md#extension_dependency) |  |
| `extension_network_observation` | [extensions.md](./schema/extensions.md#extension_network_observation-extension_observation_coverage-extension_observation_applied) |  |
| `extension_observation_applied` | [extensions.md](./schema/extensions.md#extension_network_observation-extension_observation_coverage-extension_observation_applied) |  |
| `extension_observation_coverage` | [extensions.md](./schema/extensions.md#extension_network_observation-extension_observation_coverage-extension_observation_applied) |  |
| `extension_observation_notice` | [extensions.md](./schema/extensions.md#extension_observation_notice) |  |
| `extension_registry` | [extensions.md](./schema/extensions.md#extension_registry) |  |
| `extension_run_grant` | [extensions.md](./schema/extensions.md#extension_run_grant) |  |
| `federation_grants` | [team.md](./schema/team.md#federation_grants) |  |
| `federation_known_namespaces` | [team.md](./schema/team.md#federation_known_namespaces) |  |
| `federation_namespace_filters` | [team.md](./schema/team.md#federation_namespace_filters) |  |
| `federation_namespaces` | [team.md](./schema/team.md#federation_namespaces) |  |
| `fleet_brief` | [local-compute.md](./schema/local-compute.md#fleet_brief) |  |
| `fleet_job_state` | [local-compute.md](./schema/local-compute.md#fleet_job_state) |  |
| `fleet_run` | [local-compute.md](./schema/local-compute.md#fleet_run) |  |
| `gdpr_purge_job` | [team.md](./schema/team.md#gdpr_purge_job-gdpr_purge_request) |  |
| `gdpr_purge_request` | [team.md](./schema/team.md#gdpr_purge_job-gdpr_purge_request) |  |
| `generated_tool` | [local-compute.md](./schema/local-compute.md#generated_tool) |  |
| `glossary_pass_state` | [knowledge.md](./schema/knowledge.md#glossary_pass_state) |  |
| `glossary_term` | [knowledge.md](./schema/knowledge.md#glossary_term) |  |
| `graph_relation_type` | [items-and-search.md](./schema/items-and-search.md#lineage-relation-types-in-graph_relation_type) | added columns or rows only |
| `hitl_delegations` | [team.md](./schema/team.md#team_vault_entries-team_vault_grants-hitl_delegations) |  |
| `honeytoken` | [security.md](./schema/security.md#v121--honeytokens-phase-12-wave-4-2026-12-23) |  |
| `honeytoken_alert` | [security.md](./schema/security.md#v121--honeytokens-phase-12-wave-4-2026-12-23) |  |
| `honeytoken_value` | [security.md](./schema/security.md#v121--honeytokens-phase-12-wave-4-2026-12-23) |  |
| `identity_event` | [security.md](./schema/security.md#v124--identity-events-phase-12-wave-3-2026-12-23) |  |
| `incident_alert_decision` | [briefings-and-incidents.md](./schema/briefings-and-incidents.md#v127--what-was-decided-about-each-monitoring-alert-2026-12-30) |  |
| `incident_cause` | [briefings-and-incidents.md](./schema/briefings-and-incidents.md#v130--which-deployment-the-owner-marked-as-the-cause-2026-12-30) |  |
| `incident_engine_state` | [briefings-and-incidents.md](./schema/briefings-and-incidents.md#v102--the-incident-remediation-proposals-phase-10-ic5a-2026-11-17) |  |
| `incident_proposal` | [briefings-and-incidents.md](./schema/briefings-and-incidents.md#v102--the-incident-remediation-proposals-phase-10-ic5a-2026-11-17) |  |
| `incident_record` | [briefings-and-incidents.md](./schema/briefings-and-incidents.md#v100--incident-records-and-their-versions-phase-10-ic3-2026-11-16) |  |
| `incident_record_version` | [briefings-and-incidents.md](./schema/briefings-and-incidents.md#v100--incident-records-and-their-versions-phase-10-ic3-2026-11-16) |  |
| `item` | [items-and-search.md](./schema/items-and-search.md#item) |  |
| `item_arrival` | [items-and-search.md](./schema/items-and-search.md#v126--the-order-in-which-items-arrived-2026-12-27) |  |
| `item_fts` | [items-and-search.md](./schema/items-and-search.md#item_fts) |  |
| `item_history` | [items-and-search.md](./schema/items-and-search.md#v94--item-history-phase-10-ic1-2026-11-12) |  |
| `lan_peers` | [team.md](./schema/team.md#v95--lan_peersproto_version-phase-10-fs1-2026-11-12) | added columns or rows only |
| `llm_models` | [sessions-models-and-workflows.md](./schema/sessions-models-and-workflows.md#llm_models) |  |
| `obsidian_notes` | [items-and-search.md](./schema/items-and-search.md#obsidian_notes) |  |
| `oncall_push_state` | [briefings-and-incidents.md](./schema/briefings-and-incidents.md#oncall_push_state) |  |
| `org_policy_state` | [team.md](./schema/team.md#org_policy_state-policy_anchor_pin) |  |
| `package_evidence` | [security.md](./schema/security.md#v122--supply-chain-phase-12-wave-4-2026-12-23) |  |
| `person` | [sync-and-connectors.md](./schema/sync-and-connectors.md#v125--the-mondaycom-call-budget-2026-12-26) | added columns or rows only |
| `policy_anchor_pin` | [team.md](./schema/team.md#org_policy_state-policy_anchor_pin) |  |
| `pr_changed_file` | [items-and-search.md](./schema/items-and-search.md#pr_changed_file) |  |
| `pr_files_state` | [items-and-search.md](./schema/items-and-search.md#pr_files_state) |  |
| `premortem_pass_state` | [knowledge.md](./schema/knowledge.md#premortem_pass_state) |  |
| `premortem_theme` | [knowledge.md](./schema/knowledge.md#premortem_theme) |  |
| `premortem_theme_evidence` | [knowledge.md](./schema/knowledge.md#premortem_theme_evidence) |  |
| `premortem_watcher_proposal` | [knowledge.md](./schema/knowledge.md#premortem_watcher_proposal) |  |
| `pushed_brief` | [briefings-and-incidents.md](./schema/briefings-and-incidents.md#pushed_brief) |  |
| `query_latency_log` | [items-and-search.md](./schema/items-and-search.md#query_latency_log) |  |
| `registry_liveness_state` | [extensions.md](./schema/extensions.md#registry_liveness_state) |  |
| `repo_file` | [items-and-search.md](./schema/items-and-search.md#v111--repository-files-phase-8-s1b-2026-11-30) |  |
| `sbom_artifact` | [security.md](./schema/security.md#v122--supply-chain-phase-12-wave-4-2026-12-23) |  |
| `sbom_change` | [security.md](./schema/security.md#v122--supply-chain-phase-12-wave-4-2026-12-23) |  |
| `sbom_component` | [security.md](./schema/security.md#v122--supply-chain-phase-12-wave-4-2026-12-23) |  |
| `schema_history` | [items-and-search.md](./schema/items-and-search.md#v108--warehouse-schema-history-phase-10-the-data-incident-briefs-schema-diff-2026-11-25) |  |
| `security_finding` | [security.md](./schema/security.md#v116--normalized-security-findings-phase-12-wave-1-2026-12-13) |  |
| `security_finding_advisory` | [security.md](./schema/security.md#v116--normalized-security-findings-phase-12-wave-1-2026-12-13) |  |
| `session_meta` | [sessions-models-and-workflows.md](./schema/sessions-models-and-workflows.md#v115--session-titles-and-pins-phase-85-2026-12-06) |  |
| `share_inbox` | [sharing-and-capture.md](./schema/sharing-and-capture.md#share_inbox) |  |
| `share_records` | [sharing-and-capture.md](./schema/sharing-and-capture.md#share_records) |  |
| `slow_query_log` | [items-and-search.md](./schema/items-and-search.md#slow_query_log) |  |
| `source_catchup_state` | [knowledge.md](./schema/knowledge.md#source_catchup_state) |  |
| `sub_task_results` | [sessions-models-and-workflows.md](./schema/sessions-models-and-workflows.md#sub_task_results) |  |
| `supply_repo_state` | [security.md](./schema/security.md#v122--supply-chain-phase-12-wave-4-2026-12-23) |  |
| `sync_state` | [sync-and-connectors.md](./schema/sync-and-connectors.md#sync_state) |  |
| `sync_telemetry` | [extensions.md](./schema/extensions.md#connector_migration-builtin_registry_state) | added columns or rows only |
| `team_vault_entries` | [team.md](./schema/team.md#team_vault_entries-team_vault_grants-hitl_delegations) |  |
| `team_vault_grants` | [team.md](./schema/team.md#team_vault_entries-team_vault_grants-hitl_delegations) |  |
| `tool_call_log` | [audit-and-egress.md](./schema/audit-and-egress.md#tool_call_log) |  |
| `tribal_clusters` | [team.md](./schema/team.md#tribal_clusters) |  |
| `trust_feed_state` | [extensions.md](./schema/extensions.md#trust_feed_state-trust_statement) |  |
| `trust_statement` | [extensions.md](./schema/extensions.md#trust_feed_state-trust_statement) |  |
| `trust_statement_source` | [extensions.md](./schema/extensions.md#trust_statement_source) |  |
| `user_mcp_connector` | [sync-and-connectors.md](./schema/sync-and-connectors.md#user_mcp_connector-columns-of-v65-and-v98) | added columns or rows only |
| `vec_items_1536` | [items-and-search.md](./schema/items-and-search.md#vec_items_384-vec_items_1536) |  |
| `vec_items_384` | [items-and-search.md](./schema/items-and-search.md#vec_items_384-vec_items_1536) |  |
| `watcher` | [items-and-search.md](./schema/items-and-search.md#v126--the-order-in-which-items-arrived-2026-12-27) | added columns or rows only |
| `watcher_fired_item` | [items-and-search.md](./schema/items-and-search.md#v126--the-order-in-which-items-arrived-2026-12-27) |  |
| `work_snapshot` | [briefings-and-incidents.md](./schema/briefings-and-incidents.md#v91--my-open-work-snapshots-phase-10-mb1-2026-11-11) |  |
| `workflow_import` | [sessions-models-and-workflows.md](./schema/sessions-models-and-workflows.md#v101--signed-workflow-import-provenance-and-the-replay-floor-s4-workflow-import-i59-2026-11-16) |  |
| `workflow_run` | [sessions-models-and-workflows.md](./schema/sessions-models-and-workflows.md#workflow_run-columns-of-v23) | added columns or rows only |

## Versions with a section of their own

| Version | What |
| --- | --- |
| V130 | [which deployment the owner marked as the cause (2026-12-30)](./schema/briefings-and-incidents.md#v130--which-deployment-the-owner-marked-as-the-cause-2026-12-30) |
| V129 | [a person's Azure DevOps account (2026-12-30)](./schema/sync-and-connectors.md#v129--a-persons-azure-devops-account-2026-12-30) |
| V128 | [CloudWatch is asked every 2 minutes (2026-12-30)](./schema/sync-and-connectors.md#v128--cloudwatch-is-asked-every-2-minutes-2026-12-30) |
| V127 | [what was decided about each monitoring alert (2026-12-30)](./schema/briefings-and-incidents.md#v127--what-was-decided-about-each-monitoring-alert-2026-12-30) |
| V126 | [the order in which items arrived (2026-12-27)](./schema/items-and-search.md#v126--the-order-in-which-items-arrived-2026-12-27) |
| V125 | [the monday.com call budget (2026-12-26)](./schema/sync-and-connectors.md#v125--the-mondaycom-call-budget-2026-12-26) |
| V124 | [identity events (Phase 12 Wave 3, 2026-12-23)](./schema/security.md#v124--identity-events-phase-12-wave-3-2026-12-23) |
| V123 | [access review (Phase 12 Wave 4, 2026-12-23)](./schema/security.md#v123--access-review-phase-12-wave-4-2026-12-23) |
| V122 | [supply chain (Phase 12 Wave 4, 2026-12-23)](./schema/security.md#v122--supply-chain-phase-12-wave-4-2026-12-23) |
| V121 | [honeytokens (Phase 12 Wave 4, 2026-12-23)](./schema/security.md#v121--honeytokens-phase-12-wave-4-2026-12-23) |
| V120 | [the item author index (2026-12-22)](./schema/items-and-search.md#v120--the-item-author-index-2026-12-22) |
| V119 | [the customer-data guard tables (Phase 12 Wave 5, slice 1, 2026-12-21)](./schema/security.md#v119--the-customer-data-guard-tables-phase-12-wave-5-slice-1-2026-12-21) |
| V118 | [the policy freeze flag (Phase 12 Wave 5, `nimbus panic`, 2026-12-21)](./schema/team.md#v118--the-policy-freeze-flag-phase-12-wave-5-nimbus-panic-2026-12-21) |
| V116 | [normalized security findings (Phase 12 Wave 1, 2026-12-13)](./schema/security.md#v116--normalized-security-findings-phase-12-wave-1-2026-12-13) |
| V115 | [session titles and pins (Phase 8.5, 2026-12-06)](./schema/sessions-models-and-workflows.md#v115--session-titles-and-pins-phase-85-2026-12-06) |
| V114 | [the audit decision index (Phase 8.5, consent history, 2026-12-04)](./schema/audit-and-egress.md#v114--the-audit-decision-index-phase-85-consent-history-2026-12-04) |
| V113 | [the item parent link (Phase 8.5, reviews you receive, 2026-12-03)](./schema/items-and-search.md#v113--the-item-parent-link-phase-85-reviews-you-receive-2026-12-03) |
| V112 | [item ref lookup indexes (Phase 8.5, 2026-12-03)](./schema/items-and-search.md#v112--item-ref-lookup-indexes-phase-85-2026-12-03) |
| V111 | [repository files (Phase 8 S1b, 2026-11-30)](./schema/items-and-search.md#v111--repository-files-phase-8-s1b-2026-11-30) |
| V110 | [cost line consumed quantity and priced flag (Phase 7, the Cost Pack, slice 8, 2026-11-28)](./schema/cost.md#v110--cost-line-consumed-quantity-and-priced-flag-phase-7-the-cost-pack-slice-8-2026-11-28) |
| V109 | [cost lines (Phase 7, the Cost Pack, 2026-11-26)](./schema/cost.md#v109--cost-lines-phase-7-the-cost-pack-2026-11-26) |
| V108 | [warehouse schema history (Phase 10, the Data Incident Brief's schema diff, 2026-11-25)](./schema/items-and-search.md#v108--warehouse-schema-history-phase-10-the-data-incident-briefs-schema-diff-2026-11-25) |
| V107 | [long-term episodic memory (Phase 10, owner ruling OR-S4-MEM, I61, 2026-11-23)](./schema/sessions-models-and-workflows.md#v107--long-term-episodic-memory-phase-10-owner-ruling-or-s4-mem-i61-2026-11-23) |
| V102 | [the incident remediation proposals (Phase 10 IC5a, 2026-11-17)](./schema/briefings-and-incidents.md#v102--the-incident-remediation-proposals-phase-10-ic5a-2026-11-17) |
| V101 | [signed workflow import provenance and the replay floor (S4 workflow import, I59, 2026-11-16)](./schema/sessions-models-and-workflows.md#v101--signed-workflow-import-provenance-and-the-replay-floor-s4-workflow-import-i59-2026-11-16) |
| V100 | [incident records and their versions (Phase 10 IC3, 2026-11-16)](./schema/briefings-and-incidents.md#v100--incident-records-and-their-versions-phase-10-ic3-2026-11-16) |
| V97 | [the agent door's approval list and the capture rebuild (Phase 28 AD3a-1, 2026-11-13)](./schema/sharing-and-capture.md#v97--the-agent-doors-approval-list-and-the-capture-rebuild-phase-28-ad3a-1-2026-11-13) |
| V96 | [alert sources, deploy edge types and the one-shot regraph marker (Phase 10 IC2, 2026-11-12)](./schema/briefings-and-incidents.md#v96--alert-sources-deploy-edge-types-and-the-one-shot-regraph-marker-phase-10-ic2-2026-11-12) |
| V95 | [`lan_peers.proto_version` (Phase 10 FS1, 2026-11-12)](./schema/team.md#v95--lan_peersproto_version-phase-10-fs1-2026-11-12) |
| V94 | [item history (Phase 10 IC1, 2026-11-12)](./schema/items-and-search.md#v94--item-history-phase-10-ic1-2026-11-12) |
| V93 | [morning briefing runs and deadline notices (Phase 10 MB5, 2026-11-12)](./schema/briefings-and-incidents.md#v93--morning-briefing-runs-and-deadline-notices-phase-10-mb5-2026-11-12) |
| V92 | [Slack read markers (Phase 10 MB4, 2026-11-11)](./schema/briefings-and-incidents.md#v92--slack-read-markers-phase-10-mb4-2026-11-11) |
| V91 | [my open work snapshots (Phase 10 MB1, 2026-11-11)](./schema/briefings-and-incidents.md#v91--my-open-work-snapshots-phase-10-mb1-2026-11-11) |

**SQLite write boundary.** Every production write goes through `dbRun` / `dbExec` / `dbStmtRun` in `packages/gateway/src/db/write.ts` (invariant `I14`). The wrappers translate `SQLITE_FULL` into a typed `DiskFullError`; the static-audit gate `D12` (`bun run audit:invariants`) fails the build on any direct `db.run(` / `db.exec(` outside the wrapper.
