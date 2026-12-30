/**
 * Every setting a `nimbus.toml` file can hold, one entry per table and bracket form. The gateway's
 * `known-settings-*.test.ts` derive the names from the section loaders and fail when one is missing
 * here, so add a new table or key in the same change as the code that reads it.
 */

/** The keys of a table are the user's own. */
export const ANY_KEY = "any-key";

/**
 * How the loader reads the name the user chooses, for a header that ends in `.*`: `rest` takes
 * everything after the prefix, `quoted` only a name in double quotes, `digits` only a number.
 */
export type NameMatch = "rest" | "quoted" | "digits";

export type KnownSetting = {
  /** The table name without brackets. */
  readonly header: string;
  /** Whether it is written `[[...]]`. */
  readonly array: boolean;
  readonly keys: readonly string[] | typeof ANY_KEY;
  readonly match?: NameMatch;
  /** A dotted key is judged by its first part. */
  readonly dottedKeys?: true;
  /** The loader reads the lines as TOML, so a quoted key is that key. */
  readonly toml?: true;
};

type Keys = KnownSetting["keys"];
type Extra = Pick<KnownSetting, "match" | "dottedKeys" | "toml">;

function entry(header: string, array: boolean, keys: Keys, extra: Extra = {}): KnownSetting {
  const frozen = keys === ANY_KEY ? keys : Object.freeze(keys);
  return Object.freeze({ header, array, keys: frozen, ...extra });
}
const table = (header: string, ...keys: string[]): KnownSetting => entry(header, false, keys);
const arrayTable = (header: string, ...keys: string[]): KnownSetting => entry(header, true, keys);
const userKeys = (header: string, array = false): KnownSetting => entry(header, array, ANY_KEY);
const named = (header: string, match: NameMatch, ...keys: string[]): KnownSetting =>
  entry(header, false, keys, { match });
/** A table read as TOML whole (`cost-toml.ts`, `strict-section.ts`). */
const tomlTable = (header: string, ...keys: string[]): KnownSetting =>
  entry(header, false, keys, { toml: true });
/** The same, with a key whose value is a table, so `key.part = ...` is that key. */
const tomlDotted = (header: string, array: boolean, ...keys: string[]): KnownSetting =>
  entry(header, array, keys, { toml: true, dottedKeys: true });

const SERVICE_KEYS = [
  "repos",
  "pagerduty_services",
  "deploy_workflow_pattern",
  "incident_window_minutes",
  "exclude_pr_labels",
  "deploy_environments",
  "jsm_alert_tags",
  "alert_services",
  "cloudwatch_alarms",
  "sentry_projects",
  "data_models",
  "depends_on",
  "chat_aliases",
  "argocd_apps",
  "feature_flags",
  "catalog_ref",
];

/** The team-credential connectors (`TEAM_CREDENTIAL_CONNECTORS`), a closed set. */
const TEAM_CONNECTORS = [
  "snowflake",
  "tableau",
  "looker",
  "powerbi",
  "montecarlo",
  "bigeye",
  "argocd",
  "flux",
  "mlflow",
];

const COST: readonly KnownSetting[] = [
  tomlDotted("cost", false, "internal_envs", "authoritative"),
  tomlTable("cost.focus", "dir"),
  tomlTable("cost.github", "orgs"),
  tomlDotted("cost.gitlab", false, "groups", "rate_per_minute", "currency", "runner_rates"),
  tomlDotted("cost.bitbucket", false, "workspaces", "rate_per_minute", "currency", "size_rates"),
  tomlDotted("cost.jenkins", false, "rate_per_minute", "currency", "agent_rates", "agent_cost"),
  tomlTable("cost.aws", "export", "cost_explorer"),
  tomlDotted("cost.azure", false, "export", "scopes"),
  tomlTable("cost.gcp", "export_table", "max_bytes_billed"),
  tomlTable("cost.bigquery", "projects", "region", "price_per_tib", "max_bytes_billed"),
  tomlTable("cost.snowflake", "warehouse", "role", "credit_price_usd"),
  tomlTable("cost.databricks", "warehouse_id"),
  tomlTable("cost.climatiq", "activity_id", "region", "max_items"),
  tomlDotted("cost.rule", true, "match", "set"),
  tomlDotted("cost.report", true, "name", "scope", "period", "schedule", "tz"),
  tomlDotted(
    "cost.report.channel",
    true,
    "report",
    "kind",
    "to",
    "format",
    "breakdown",
    "template",
    "template_file",
    "subject",
  ),
];

const CONNECTORS: readonly KnownSetting[] = [
  ...TEAM_CONNECTORS.map((name) => table(`connectors.${name}`, "credential", "team_entry")),
  table("connectors.discord", "history_days"),
  table("connectors.workday", "time_off_history_days"),
  arrayTable("connectors.workday.reports", "label", "url", "key_field", "fields"),
];

const MODELS_AND_MEDIA: readonly KnownSetting[] = [
  table(
    "llm",
    "prefer_local",
    "local_model",
    "llamacpp_server_path",
    "min_reasoning_params",
    "enforce_air_gap",
    "max_agent_depth",
    "max_tool_calls_per_session",
    "route_priority",
    "local_context_tokens",
  ),
  named("llm.local.*", "rest", "runtime", "model", "base_url"),
  named("llm.remote.*", "rest", "enabled", "model", "base_url"),
  table("llm.tasks", "classification", "reasoning", "summarisation", "agent_step"),
  table(
    "embedding",
    "enabled",
    "provider",
    "model",
    "chunk_tokens",
    "chunk_overlap_tokens",
    "backfill_batch_size",
    "pause_on_battery",
  ),
  table(
    "voice",
    "enabled",
    "whisper_path",
    "whisper_model",
    "wake_word_whisper_model",
    "wake_word",
    "piper_path",
    "piper_model",
  ),
  table(
    "multimodal",
    "enabled",
    "vlm_base_url",
    "vlm_model",
    "remote_vlm",
    "max_frames",
    "fetch_budget_bytes",
  ),
];

const AGENTS_AND_PASSES: readonly KnownSetting[] = [
  table("agents", "synthesis", "synthesis_timeout_ms", "visible", "show", "hide"),
  table("persona", "tone", "voice"),
  table("personalization", "tone", "verbosity", "tool_order", "hide_tools"),
  table("session", "memory_ttl_hours"),
  table("memory", "episodic", "recall_remote", "retention_days"),
  table("briefs", "enabled", "prefer_local", "ttl_minutes"),
  table(
    "glossary",
    "enabled",
    "use_llm",
    "max_new_terms_per_pass",
    "stats_recheck_per_pass",
    "stats_recheck_cooldown_ms",
    "retry_base_cooldown_ms",
    "min_doc_freq",
    "debounce_ms",
    "consolidate_timeout_ms",
  ),
  userKeys("glossary.terms"),
  userKeys("glossary.synonyms"),
  table(
    "decisions",
    "enabled",
    "use_llm",
    "min_confidence",
    "max_llm_calls_per_pass",
    "debounce_ms",
    "retry_cooldown_ms",
  ),
  table(
    "ownership",
    "enabled",
    "debounce_ms",
    "half_life_days",
    "min_share",
    "max_owners_per_path",
    "ignore_globs",
  ),
  table(
    "premortem",
    "enabled",
    "use_llm",
    "debounce_ms",
    "max_llm_calls_per_pass",
    "max_cohort_size",
    "max_candidate_scan",
  ),
  table("negotiate", "personal_sources"),
  table("sources", "map", "exclude"),
  table(
    "fleet",
    "enabled",
    "allow_remote",
    "require_ac_power",
    "remote_call_budget",
    "min_idle_seconds",
    "retention_days",
  ),
  // Besides the reserved keys, every key of a job is a parameter of its agent.
  userKeys("fleet.job", true),
];

const ACTIONS_AND_TOOLS: readonly KnownSetting[] = [
  table("code_execution", "enabled", "max_wall_clock_ms", "max_output_bytes", "allowed_runtimes"),
  table(
    "computer_use",
    "enabled",
    "allowed_lanes",
    "max_actions",
    "max_wall_clock_ms",
    "browser_profile_dir",
    "snapshot_max_bytes",
    "snapshot_retention_days",
  ),
  table(
    "tool_generation",
    "enabled",
    "drafting",
    "max_tools_per_session",
    "max_requests_per_tool",
    "request_timeout_ms",
    "model_tools",
  ),
  table("automation", "graph_conditions"),
  table("standing", "suggest_after"),
  table("orchestration", "run_retention_days"),
  table(
    "mcp_sink",
    "enabled",
    "kinds",
    "max_per_hour",
    "max_pending",
    "action_ttl_hours",
    "action_max_pending",
    "approve_in",
  ),
  table("extensions", "runtime", "update_check_interval_hours", "trust_check_interval_hours"),
];

const DATA_AND_SECURITY: readonly KnownSetting[] = [
  arrayTable(
    "filesystem.roots",
    "path",
    "git_aware",
    "code_index",
    "code_max_files",
    "media_index",
    "dependency_graph",
    "exclude",
  ),
  table(
    "index",
    "history_retention_days",
    "schema_history_retention_days",
    "dbt_test_retention_days",
  ),
  table("openapi", "max_walk_depth", "max_spec_bytes", "ignore_globs"),
  table("clips", "pdf_hosts"),
  table("audit", "tool_call_log_retention_days"),
  table("security", "extended_patterns"),
  arrayTable("security.allowlist", "fingerprint"),
  userKeys("security.project_repos"),
  table("guard", "own_domains"),
  table("user", "me_person_id", "mePersonId"),
  table("vault", "backend", "key_file", "key_source"),
  table("telemetry", "enabled", "endpoint", "flush_interval_seconds"),
  table("updater", "enabled", "url", "check_on_startup", "auto_apply"),
  tomlTable(
    "supply_chain",
    "repos",
    "registries",
    "private_packages",
    "license_deny",
    "license_allow",
  ),
  tomlTable("access_review", "aws", "unused_days", "ignore"),
  entry("access_review.terraform", true, ["account", "repo", "base", "files"], { toml: true }),
  table("time", "week_start"),
  tomlTable("aws_security", "guardduty", "security_hub", "regions"),
  tomlTable("azure_devops", "projects"),
  table("trivy", "enabled", "binary", "offline", "timeout_seconds"),
  named("posture.target.*", "rest", "accounts", "wiz_projects", "repos", "cluster", "criticality"),
  table("deps", "watch_threshold"),
  table("flags", "stale_after_days"),
];

const TEAM: readonly KnownSetting[] = [
  table("federation", "enabled", "consent_timeout_seconds", "mdns_enabled", "mdns_bind"),
  named("federation.preflight.*", "quoted", "command", "args", "cwd", "timeout_seconds"),
  named("hitl.quorum.*", "quoted", "approvers", "window_seconds"),
  table(
    "lan",
    "enabled",
    "port",
    "bind",
    "pairing_window_seconds",
    "max_failed_attempts",
    "lockout_seconds",
    "min_protocol",
  ),
  table(
    "identity",
    "enabled",
    "issuer",
    "client_id",
    "scopes",
    "session_grace_seconds",
    "revalidate_interval_seconds",
    "token_refresh_skew_seconds",
    "jwks_max_age_seconds",
  ),
  table("scim", "enabled"),
  table(
    "chatops",
    "enabled",
    "slack_enabled",
    "teams_enabled",
    "bot_vault_entry",
    "teams_bot_app_id",
    "identity_cache_ttl_seconds",
  ),
  table(
    "tribal",
    "enabled",
    "match",
    "min_occurrences",
    "window_days",
    "cooldown_days",
    "watch_channels",
  ),
  table("tribal.notion", "database_id"),
  table("tribal.confluence", "space_key", "parent_page_id"),
  table("share.http_sink", "url", "auth_header_name", "auth_vault_key"),
  table("github", "watch_repos"),
];

const OPERATIONS: readonly KnownSetting[] = [
  named("ci.service.*", "rest", ...SERVICE_KEYS),
  named("metrics.dora.*", "rest", ...SERVICE_KEYS),
  table("pagerduty", "max_pages_per_sync", "severity_p1_aliases"),
  table("monday", "daily_calls"),
  named("monday.boards.*", "digits", "status", "owner", "due"),
  table("notifications", "enabled", "content"),
  table("watcher.anomaly", "notify", "min_interval_minutes", "min_score"),
  table(
    "watcher.chatops",
    "enabled",
    "namespace",
    "channel",
    "watchers",
    "min_interval_minutes",
    "max_per_hour",
  ),
  table(
    "briefing",
    "enabled",
    "schedule",
    "tz",
    "sections",
    "retention_days",
    "snapshot_interval_minutes",
  ),
  table("briefing.deadlines", "enabled", "lead_hours", "quiet_hours"),
  table("preflight.risk", "quiet_days", "quiet_hours", "tz", "fail_at"),
  table("oncall.push", "enabled", "severities", "sources", "chatops_namespace", "retention_days"),
  table(
    "incident",
    "enabled",
    "severities",
    "bigeye_sla_statuses",
    "guardduty_severities",
    "retention_days",
    "lookback_days",
    "data_schema_lookback_hours",
    "anomaly_z",
  ),
  arrayTable("incident.expect", "kind", "service", "type", "max_gap"),
  table("monitoring", "service_label"),
  table("incident.scribe", "enabled"),
  table(
    "finops",
    "max_series",
    "retain_days",
    "anomaly_ratio",
    "anomaly_min_amount",
    "notify",
    "notify_min_interval_minutes",
  ),
  table("iac", "cost_estimator", "aws_role_arn", "aws_vault_path", "vault_addr", "vault_namespace"),
  table("iac.drift", "schedule", "tz", "notify"),
];

export const KNOWN_SETTINGS: readonly KnownSetting[] = Object.freeze([
  ...COST,
  ...CONNECTORS,
  ...MODELS_AND_MEDIA,
  ...AGENTS_AND_PASSES,
  ...ACTIONS_AND_TOOLS,
  ...DATA_AND_SECURITY,
  ...TEAM,
  ...OPERATIONS,
]);
