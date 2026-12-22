/**
 * Every indexed-schema migration in order, one entry per version. Append-only: the order and the
 * version numbers are data. New steps go to `steps-v114-plus.ts`, which the table ends with.
 */

import { CONNECTOR_REMOVE_INTENT_V15_SQL } from "../../connectors/remove-intent.ts";
import { API_ENDPOINT_V25_SCHEMA_SQL } from "../api-endpoint-v25-sql.ts";
import { AUDIT_SESSION_V24_SCHEMA_SQL } from "../audit-session-v24-sql.ts";
import { BODY_STORE_V48_SQL } from "../body-store-v48-sql.ts";
import { BRIEFING_V93_SQL } from "../briefing-v93-sql.ts";
import { CAPTURE_V67_SQL } from "../capture-v67-sql.ts";
import { CHAT_READ_MARKER_V92_SQL } from "../chat-read-marker-v92-sql.ts";
import { COMPUTER_USE_V57_SQL } from "../computer-use-v57-sql.ts";
import { CONNECTOR_CONFIGURED_V56_SQL } from "../connector-configured-v56-sql.ts";
import { CONNECTOR_DEPTH_V21_SQL } from "../connector-depth-v21-sql.ts";
import { CONNECTOR_HEALTH_V13_SQL } from "../connector-health-v13-sql.ts";
import { CONNECTOR_MIGRATION_V73_SQL } from "../connector-migration-v73-sql.ts";
import { CONNECTOR_WRITE_APPROVED_V84_SQL } from "../connector-write-approved-v84-sql.ts";
import { CONNECTOR_WRITE_ENABLEMENT_V83_SQL } from "../connector-write-enablement-v83-sql.ts";
import { CONNECTOR_WRITE_IAC_V85_SQL } from "../connector-write-iac-v85-sql.ts";
import { CONNECTOR_WRITE_K8S_V86_SQL } from "../connector-write-k8s-v86-sql.ts";
import { COST_LINE_V109_SQL } from "../cost-line-v109-sql.ts";
import { DECISIONS_V47_SQL } from "../decisions-v47-sql.ts";
import { DEPLOYMENT_V28_SCHEMA_SQL } from "../deployment-v28-sql.ts";
import { DEPTH_DEFAULT_V49_SQL } from "../depth-default-v49-sql.ts";
import { EGRESS_LEDGER_V44_SQL } from "../egress-ledger-v44-sql.ts";
import { ENTITY_METADATA_V54_SQL } from "../entity-metadata-v54-sql.ts";
import { EPISODIC_MEMORY_V107_SQL } from "../episodic-memory-v107-sql.ts";
import { EXTENSION_DEPENDENCY_REGISTRY_V78_SQL } from "../extension-dependency-registry-v78-sql.ts";
import { V31_EXTENSION_DEPENDENCY_SQL } from "../extension-dependency-v31-sql.ts";
import { EXTENSION_KIND_V79_SQL } from "../extension-kind-v79-sql.ts";
import { EXTENSION_OBSERVATION_NOTICE_V82_SQL } from "../extension-observation-notice-v82-sql.ts";
import { EXTENSION_OBSERVATION_V81_SQL } from "../extension-observation-v81-sql.ts";
import { EXTENSION_REGISTRY_V71_SQL } from "../extension-registry-v71-sql.ts";
import { EXTENSION_RUN_GRANT_CREDENTIALS_V72_SQL } from "../extension-run-grant-credentials-v72-sql.ts";
import { EXTENSION_RUN_GRANT_V70_SQL } from "../extension-run-grant-v70-sql.ts";
import { EXTENSION_TREE_DIGEST_V66_SQL } from "../extension-tree-digest-v66-sql.ts";
import { V33_FEDERATION_SQL } from "../federation-v33-sql.ts";
import { FLEET_SUBJECTS_V63_SQL } from "../fleet-subjects-v63-sql.ts";
import { FLEET_V60_SQL } from "../fleet-v60-sql.ts";
import { GDPR_V37_SQL } from "../gdpr-v37-sql.ts";
import { GENERATED_TOOL_V61_SQL } from "../generated-tool-v61-sql.ts";
import { V32_GIT_BLAME_LINE_SQL } from "../git-blame-line-v32-sql.ts";
import { GLOSSARY_DEFINITION_LOCAL_V75_SQL } from "../glossary-definition-local-v75-sql.ts";
import { GLOSSARY_MANUAL_V46_SQL } from "../glossary-manual-v46-sql.ts";
import { GLOSSARY_V45_SQL } from "../glossary-v45-sql.ts";
import { GRAPH_LINEAGE_TYPES_V40_SQL } from "../graph-lineage-types-v40-sql.ts";
import { GRAPH_RELATION_TYPES_V12_SQL } from "../graph-relation-types-v12-sql.ts";
import { GRAPH_V7_MIGRATION_SQL } from "../graph-v7-sql.ts";
import { V34_IDENTITY_SQL } from "../identity-v34-sql.ts";
import { INCIDENT_ALERT_SOURCES_V96_SQL } from "../incident-alert-sources-v96-sql.ts";
import { INCIDENT_PREDICT_V103_SQL } from "../incident-predict-v103-sql.ts";
import { INCIDENT_PROPOSAL_V102_SQL } from "../incident-proposal-v102-sql.ts";
import {
  INCIDENT_RECORD_V100_DESCRIPTION,
  INCIDENT_RECORD_V100_SQL,
} from "../incident-record-v100-sql.ts";
import { INCIDENT_RUNBOOK_V104_SQL } from "../incident-runbook-v104-sql.ts";
import { ITEM_HISTORY_V94_SQL } from "../item-history-v94-sql.ts";
import { KNOWN_NAMESPACES_V38_SQL } from "../known-namespaces-v38-sql.ts";
import { LAN_PEERS_V19_SQL } from "../lan-peers-v19-sql.ts";
import { LLM_TASK_DEFAULTS_V20_SQL } from "../llm-task-defaults-v20-sql.ts";
import { MEDIA_GRANT_V59_SQL } from "../media-grant-v59-sql.ts";
import { MEDIA_PASS_V58_SQL } from "../media-pass-v58-sql.ts";
import {
  OBSIDIAN_NOTES_V26_SCHEMA_SQL,
  OBSIDIAN_NOTES_V26_SEED_SQL,
} from "../obsidian-notes-v26-sql.ts";
import { ONCALL_PUSH_V64_SQL } from "../oncall-push-v64-sql.ts";
import {
  OWNERSHIP_PASS_STATE_V51_SQL,
  OWNERSHIP_RELATION_TYPES_V51_SQL,
  SCHEMA_V50_RESERVED_SQL,
} from "../ownership-v51-sql.ts";
import { POLICY_V36_SQL } from "../policy-v36-sql.ts";
import { PR_CHANGED_FILE_V55_SQL } from "../pr-changed-file-v55-sql.ts";
import { PR_COMMIT_RELATION_V27_SEED_SQL } from "../pr-commit-relation-v27-sql.ts";
import { PREMORTEM_V53_SQL } from "../premortem-v53-sql.ts";
import { QUERY_LATENCY_V14_SQL } from "../query-latency-v14-sql.ts";
import { REGISTRY_LIVENESS_V80_SQL } from "../registry-liveness-v80-sql.ts";
import { REPO_FILE_V111_SQL } from "../repo-file-v111-sql.ts";
import { RESOLVE_REF_V112_SQL } from "../resolve-ref-v112-sql.ts";
import { SCHEDULER_V2_MIGRATION_SQL } from "../scheduler-schema-sql.ts";
import {
  SCHEMA_HISTORY_V108_DESCRIPTION,
  SCHEMA_HISTORY_V108_SQL,
} from "../schema-history-v108-sql.ts";
import { INITIAL_SCHEMA_SQL } from "../schema-sql.ts";
import { SHARE_INBOX_V43_SQL } from "../share-inbox-v43-sql.ts";
import { SHARE_RECORDS_V41_SQL } from "../share-records-v41-sql.ts";
import { SOURCE_CATCHUP_V74_SQL } from "../source-catchup-v74-sql.ts";
import { STANDING_RULE_V88_SQL } from "../standing-rule-v88-sql.ts";
import { STANDING_SUGGESTION_V90_SQL } from "../standing-suggestion-v90-sql.ts";
import { SUB_TASK_RESULTS_V17_SQL } from "../sub-task-results-v17-sql.ts";
import { V35_TEAM_VAULT_SQL } from "../team-vault-v35-sql.ts";
import { TOOL_CALL_LOG_V29_SCHEMA_SQL } from "../tool-call-log-v29-sql.ts";
import { TOOL_CALL_PARAMS_V42_SQL } from "../tool-call-params-v42-sql.ts";
import { TRIBAL_CLUSTERS_V39_SQL } from "../tribal-clusters-v39-sql.ts";
import { TRUST_LAYER_V76_SQL } from "../trust-layer-v76-sql.ts";
import { TRUST_STATEMENT_SOURCE_V77_SQL } from "../trust-statement-source-v77-sql.ts";
import {
  UNIFIED_ITEM_V3_MIGRATE_FROM_LEGACY_SQL,
  UNIFIED_ITEM_V3_SCHEMA_SQL,
} from "../unified-item-v3-sql.ts";
import { USER_MCP_GRANTS_V65_SQL } from "../user-mcp-grants-v65-sql.ts";
import { USER_MCP_V11_MIGRATION_SQL } from "../user-mcp-v11-sql.ts";
import { VEC_JOIN_INDEX_V62_SQL } from "../vec-join-index-v62-sql.ts";
import { WATCHER_GRAPH_V22_SQL } from "../watcher-graph-v22-sql.ts";
import { WATCHER_V8_MIGRATION_SQL } from "../watcher-v8-sql.ts";
import { WORK_SNAPSHOT_V91_SQL } from "../work-snapshot-v91-sql.ts";
import { WORKFLOW_IMPORT_V101_SQL } from "../workflow-import-v101-sql.ts";
import { WORKFLOW_RUN_COLUMNS_V23_SQL } from "../workflow-run-columns-v23-sql.ts";
import { WORKFLOW_SCHEDULE_V89_SQL } from "../workflow-schedule-v89-sql.ts";
import { WORKFLOW_V9_MIGRATION_SQL } from "../workflow-v9-sql.ts";
import { migrateIndexedV17ToV18 } from "./audit-chain-step.ts";
import {
  migrateIndexedV3ToV4,
  migrateIndexedV4ToV5,
  migrateIndexedV15ToV16,
  migrateIndexedV94ToV95,
  migrateIndexedV97ToV98,
  migrateIndexedV98ToV99,
  migrateIndexedV104ToV105,
  migrateIndexedV105ToV106,
  migrateIndexedV109ToV110,
  migrateIndexedV112ToV113,
} from "./column-steps.ts";
import {
  migrateIndexedV5ToV6,
  migrateIndexedV9ToV10,
  migrateIndexedV29ToV30,
  migrateIndexedV51ToV52,
  migrateIndexedV67ToV68,
  migrateIndexedV68ToV69,
  migrateIndexedV86ToV87,
  migrateIndexedV96ToV97,
} from "./hand-written-steps.ts";
import { type IndexedSchemaStep, simpleStep } from "./step-helpers.ts";
import { STEPS_V114_PLUS } from "./steps-v114-plus.ts";

export const INDEXED_SCHEMA_STEPS: readonly IndexedSchemaStep[] = [
  simpleStep(0, 1, "initial filesystem schema", INITIAL_SCHEMA_SQL),
  simpleStep(1, 2, "scheduler_state + sync_telemetry", SCHEDULER_V2_MIGRATION_SQL),
  simpleStep(2, 3, "unified item + item_fts + person", [
    UNIFIED_ITEM_V3_SCHEMA_SQL,
    UNIFIED_ITEM_V3_MIGRATE_FROM_LEGACY_SQL,
  ]),
  { fromVersion: 3, toVersion: 4, apply: migrateIndexedV3ToV4 },
  { fromVersion: 4, toVersion: 5, apply: migrateIndexedV4ToV5 },
  { fromVersion: 5, toVersion: 6, apply: migrateIndexedV5ToV6 },
  simpleStep(6, 7, "graph_entity + graph_relation", GRAPH_V7_MIGRATION_SQL),
  simpleStep(7, 8, "watcher + watcher_event", WATCHER_V8_MIGRATION_SQL),
  simpleStep(8, 9, "workflow tables", WORKFLOW_V9_MIGRATION_SQL),
  { fromVersion: 9, toVersion: 10, apply: migrateIndexedV9ToV10 },
  simpleStep(10, 11, "user_mcp_connector", USER_MCP_V11_MIGRATION_SQL),
  simpleStep(11, 12, "graph_relation_type filesystem edges", GRAPH_RELATION_TYPES_V12_SQL),
  simpleStep(12, 13, "connector health state + history", CONNECTOR_HEALTH_V13_SQL),
  simpleStep(13, 14, "query_latency_log + slow_query_log", QUERY_LATENCY_V14_SQL),
  simpleStep(
    14,
    15,
    "connector_remove_intent (crash-safe removal WAL)",
    CONNECTOR_REMOVE_INTENT_V15_SQL,
  ),
  { fromVersion: 15, toVersion: 16, apply: migrateIndexedV15ToV16 },
  simpleStep(
    16,
    17,
    "sub_task_results (multi-agent sub-task persistence)",
    SUB_TASK_RESULTS_V17_SQL,
  ),
  { fromVersion: 17, toVersion: 18, apply: migrateIndexedV17ToV18 },
  simpleStep(18, 19, "lan_peers (LAN remote-access peer registry)", LAN_PEERS_V19_SQL),
  simpleStep(
    19,
    20,
    "llm_task_defaults (per-task-type LLM model defaults)",
    LLM_TASK_DEFAULTS_V20_SQL,
  ),
  simpleStep(20, 21, "sync_state.depth (per-connector reindex depth)", CONNECTOR_DEPTH_V21_SQL),
  simpleStep(
    21,
    22,
    "watcher.graph_predicate_json (graph-aware conditions)",
    WATCHER_GRAPH_V22_SQL,
  ),
  simpleStep(
    22,
    23,
    "workflow_run.dry_run + workflow_run.params_override_json (WS5-D Polish)",
    WORKFLOW_RUN_COLUMNS_V23_SQL,
  ),
  simpleStep(
    23,
    24,
    "audit_log.session_id (transcript rehydration support)",
    AUDIT_SESSION_V24_SCHEMA_SQL,
  ),
  simpleStep(24, 25, "api_endpoint shadow table (Wave A PR 1)", API_ENDPOINT_V25_SCHEMA_SQL),
  simpleStep(25, 26, "obsidian_notes shadow table (Wave A PR 2)", [
    OBSIDIAN_NOTES_V26_SCHEMA_SQL,
    OBSIDIAN_NOTES_V26_SEED_SQL,
  ]),
  simpleStep(
    26,
    27,
    "merged_as graph_relation_type (DORA Lead Time, T4 PR 2)",
    PR_COMMIT_RELATION_V27_SEED_SQL,
  ),
  simpleStep(27, 28, "deployment_items shadow table (T4 PR 3b)", DEPLOYMENT_V28_SCHEMA_SQL),
  simpleStep(28, 29, "tool_call_log audit table (T6 PR 2)", TOOL_CALL_LOG_V29_SCHEMA_SQL),
  { fromVersion: 29, toVersion: 30, apply: migrateIndexedV29ToV30 },
  simpleStep(
    30,
    31,
    "extension_dependency table + reverse-dep index (T2 PR 4)",
    V31_EXTENSION_DEPENDENCY_SQL,
  ),
  simpleStep(
    31,
    32,
    "git_blame_line table (security scan v2 blame attribution)",
    V32_GIT_BLAME_LINE_SQL,
  ),
  simpleStep(
    32,
    33,
    "federation namespaces/filters/grants + audit_log.federation_json (federation v33)",
    V33_FEDERATION_SQL,
  ),
  simpleStep(
    33,
    34,
    "identity_session/scim_user/identity_binding/oidc_jwks_cache (identity v34)",
    V34_IDENTITY_SQL,
  ),
  simpleStep(
    34,
    35,
    "team_vault_entries/grants + hitl_delegations (team vault + multi-user/quorum HITL v35)",
    V35_TEAM_VAULT_SQL,
  ),
  simpleStep(35, 36, "org_policy_state + policy_anchor_pin (policy v36)", POLICY_V36_SQL),
  simpleStep(36, 37, "gdpr_purge_job + gdpr_purge_request (gdpr purge ledger v37)", GDPR_V37_SQL),
  simpleStep(37, 38, "federation_known_namespaces asker-side cache", KNOWN_NAMESPACES_V38_SQL),
  simpleStep(
    38,
    39,
    "tribal_clusters (tribal-knowledge cluster ledger v39)",
    TRIBAL_CLUSTERS_V39_SQL,
  ),
  simpleStep(
    39,
    40,
    "graph lineage relation types (data-warehouse/BI lineage v40)",
    GRAPH_LINEAGE_TYPES_V40_SQL,
  ),
  simpleStep(40, 41, "share_records (share & virality ledger v41)", SHARE_RECORDS_V41_SQL),
  simpleStep(41, 42, "tool_call_log.params_json (recipe params v42)", TOOL_CALL_PARAMS_V42_SQL),
  simpleStep(42, 43, "share_inbox (sovereign-mesh referral v43)", SHARE_INBOX_V43_SQL),
  simpleStep(43, 44, "egress_ledger (provable-locality primitive v44)", EGRESS_LEDGER_V44_SQL),
  simpleStep(
    44,
    45,
    "glossary_term + glossary_pass_state (implicit-knowledge glossary v45)",
    GLOSSARY_V45_SQL,
  ),
  simpleStep(
    45,
    46,
    "glossary_term.definition_source allows 'manual' (v46)",
    GLOSSARY_MANUAL_V46_SQL,
  ),
  simpleStep(
    46,
    47,
    "decision_record + decision_evidence + decision_pass_state (implicit ADR extractor v47)",
    DECISIONS_V47_SQL,
  ),
  simpleStep(
    47,
    48,
    "item.body + body_complete; item_fts over body (full-body store v48)",
    BODY_STORE_V48_SQL,
  ),
  simpleStep(
    48,
    49,
    "connector depth default summary->full (enforced depth v49)",
    DEPTH_DEFAULT_V49_SQL,
  ),
  // This description PERSISTS into every user's `_schema_migrations` ledger, so it must not
  // carry the retracted "reserved for X" claim — the slot is a permanent no-op (see
  // `SCHEMA_V50_RESERVED_SQL`).
  simpleStep(
    49,
    50,
    "V50 retired no-op (never backfill; a DB at V51 never re-enters this step)",
    SCHEMA_V50_RESERVED_SQL,
  ),
  simpleStep(50, 51, "ownership relation types + ownership_pass_state", [
    OWNERSHIP_RELATION_TYPES_V51_SQL,
    OWNERSHIP_PASS_STATE_V51_SQL,
  ]),
  { fromVersion: 51, toVersion: 52, apply: migrateIndexedV51ToV52 },
  simpleStep(52, 53, "premortem theme extraction tables", PREMORTEM_V53_SQL),
  simpleStep(53, 54, "graph_entity metadata namespacing", ENTITY_METADATA_V54_SQL),
  simpleStep(54, 55, "PR changed-file paths + coverage", PR_CHANGED_FILE_V55_SQL),
  simpleStep(
    55,
    56,
    "sync_state.configured (never-set-up connectors)",
    CONNECTOR_CONFIGURED_V56_SQL,
  ),
  simpleStep(56, 57, "computer-use session + action stream", COMPUTER_USE_V57_SQL),
  simpleStep(57, 58, "multimodal understanding pass cursor", MEDIA_PASS_V58_SQL),
  simpleStep(58, 59, "multimodal remote-model grants", MEDIA_GRANT_V59_SQL),
  simpleStep(59, 60, "agent fleet scheduling", FLEET_V60_SQL),
  simpleStep(60, 61, "saved generated tools (persistence + signing)", GENERATED_TOOL_V61_SQL),
  simpleStep(61, 62, "vec_rowid join indexes (KNN-driven vector search)", VEC_JOIN_INDEX_V62_SQL),
  simpleStep(
    62,
    63,
    "fleet subject enumeration (brief subject_key + sweep cursor)",
    FLEET_SUBJECTS_V63_SQL,
  ),
  simpleStep(
    63,
    64,
    "on-call pushed briefs (pushed_brief + oncall_push_state)",
    ONCALL_PUSH_V64_SQL,
  ),
  simpleStep(
    64,
    65,
    "user MCP grants (read paths, network hosts, model access)",
    USER_MCP_GRANTS_V65_SQL,
  ),
  simpleStep(65, 66, "extension tree digest", EXTENSION_TREE_DIGEST_V66_SQL),
  simpleStep(66, 67, "MCP capture sink queue (capture)", CAPTURE_V67_SQL),
  { fromVersion: 67, toVersion: 68, apply: migrateIndexedV67ToV68 },
  { fromVersion: 68, toVersion: 69, apply: migrateIndexedV68ToV69 },
  simpleStep(69, 70, "extension run grants (extension_run_grant)", EXTENSION_RUN_GRANT_V70_SQL),
  simpleStep(
    70,
    71,
    "extension registries (extension_registry) + extension source columns",
    EXTENSION_REGISTRY_V71_SQL,
  ),
  simpleStep(
    71,
    72,
    "extension run-grant credentials (extension_run_grant.credentials_json)",
    EXTENSION_RUN_GRANT_CREDENTIALS_V72_SQL,
  ),
  simpleStep(
    72,
    73,
    "connector migration + built-in registry state + sync_telemetry.items_dropped",
    CONNECTOR_MIGRATION_V73_SQL,
  ),
  simpleStep(
    73,
    74,
    "source catch-up cursors + decision_record.scored_kind",
    SOURCE_CATCHUP_V74_SQL,
  ),
  simpleStep(
    74,
    75,
    "glossary_term.definition_local (§ 7.1 routing of a stored definition)",
    GLOSSARY_DEFINITION_LOCAL_V75_SQL,
  ),
  simpleStep(
    75,
    76,
    "trust layer: statements, feed state, index hash floors, verifying-key fingerprint, run-grant acknowledgements",
    TRUST_LAYER_V76_SQL,
  ),
  simpleStep(
    76,
    77,
    "trust_statement_source: every source a trust statement arrived from (publisher statements scoped to their registry)",
    TRUST_STATEMENT_SOURCE_V77_SQL,
  ),
  simpleStep(
    77,
    78,
    "extension_dependency.depends_on_registry + extension.installed_as_dependency (registry-scoped dependency resolution)",
    EXTENSION_DEPENDENCY_REGISTRY_V78_SQL,
  ),
  simpleStep(
    78,
    79,
    "extension.kind (starter packs: a package of dependencies with no code)",
    EXTENSION_KIND_V79_SQL,
  ),
  simpleStep(79, 80, "registry liveness floor", REGISTRY_LIVENESS_V80_SQL),
  simpleStep(80, 81, "extension network observation", EXTENSION_OBSERVATION_V81_SQL),
  simpleStep(
    81,
    82,
    "extension observation notice (one notification a day)",
    EXTENSION_OBSERVATION_NOTICE_V82_SQL,
  ),
  simpleStep(82, 83, "connector write opt-in table", CONNECTOR_WRITE_ENABLEMENT_V83_SQL),
  simpleStep(83, 84, "connector write approved set (re-consent)", CONNECTOR_WRITE_APPROVED_V84_SQL),
  simpleStep(84, 85, "iac approved directories and clouds", CONNECTOR_WRITE_IAC_V85_SQL),
  simpleStep(85, 86, "kubernetes approved contexts and namespaces", CONNECTOR_WRITE_K8S_V86_SQL),
  { fromVersion: 86, toVersion: 87, apply: migrateIndexedV86ToV87 },
  simpleStep(
    87,
    88,
    "standing approval rules and their fires (Phase 10 SA3)",
    STANDING_RULE_V88_SQL,
  ),
  simpleStep(
    88,
    89,
    "workflow schedules and blocked runs (Phase 10 SA4)",
    WORKFLOW_SCHEDULE_V89_SQL,
  ),
  simpleStep(
    89,
    90,
    "approval learning streaks and suggestions (Phase 10 SA5)",
    STANDING_SUGGESTION_V90_SQL,
  ),
  simpleStep(90, 91, "my open work snapshots (Phase 10 MB1)", WORK_SNAPSHOT_V91_SQL),
  simpleStep(91, 92, "slack read markers (Phase 10 MB4)", CHAT_READ_MARKER_V92_SQL),
  simpleStep(92, 93, "morning briefing runs and deadline notices (Phase 10 MB5)", BRIEFING_V93_SQL),
  simpleStep(93, 94, "item history, sync-time state changes (Phase 10 IC1)", ITEM_HISTORY_V94_SQL),
  { fromVersion: 94, toVersion: 95, apply: migrateIndexedV94ToV95 },
  simpleStep(
    95,
    96,
    "incident alert sources: deploy edge types, deployment sha index, one-shot regraph marker (Phase 10 IC2)",
    INCIDENT_ALERT_SOURCES_V96_SQL,
  ),
  { fromVersion: 96, toVersion: 97, apply: migrateIndexedV96ToV97 },
  { fromVersion: 97, toVersion: 98, apply: migrateIndexedV97ToV98 },
  { fromVersion: 98, toVersion: 99, apply: migrateIndexedV98ToV99 },
  simpleStep(99, 100, INCIDENT_RECORD_V100_DESCRIPTION, INCIDENT_RECORD_V100_SQL),
  simpleStep(
    100,
    101,
    "signed workflow import provenance and replay floor (I59)",
    WORKFLOW_IMPORT_V101_SQL,
  ),
  simpleStep(
    101,
    102,
    "incident remediation proposals and engine state (Phase 10 IC5a)",
    INCIDENT_PROPOSAL_V102_SQL,
  ),
  simpleStep(
    102,
    103,
    "incident findings and the anomaly baseline (Phase 10 IC8)",
    INCIDENT_PREDICT_V103_SQL,
  ),
  simpleStep(103, 104, "incident runbook step state (Phase 10 IC6)", INCIDENT_RUNBOOK_V104_SQL),
  { fromVersion: 104, toVersion: 105, apply: migrateIndexedV104ToV105 },
  { fromVersion: 105, toVersion: 106, apply: migrateIndexedV105ToV106 },
  simpleStep(106, 107, "long-term episodic memory (Phase 10, I61)", EPISODIC_MEMORY_V107_SQL),
  simpleStep(107, 108, SCHEMA_HISTORY_V108_DESCRIPTION, SCHEMA_HISTORY_V108_SQL),
  simpleStep(108, 109, "cost lines (Phase 7, the Cost Pack)", COST_LINE_V109_SQL),
  { fromVersion: 109, toVersion: 110, apply: migrateIndexedV109ToV110 },
  simpleStep(110, 111, "repository files (Phase 8 S1b)", REPO_FILE_V111_SQL),
  simpleStep(111, 112, "item ref lookup indexes (Phase 8.5)", RESOLVE_REF_V112_SQL),
  { fromVersion: 112, toVersion: 113, apply: migrateIndexedV112ToV113 },
  ...STEPS_V114_PLUS,
];
