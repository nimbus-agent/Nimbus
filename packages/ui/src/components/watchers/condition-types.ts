/**
 * The condition types the gateway's watcher engine can actually evaluate. `watcher.create` rejects
 * anything else with `-32602`, so an entry here that the gateway does not know makes the dialog
 * unusable, and a missing entry hides a working condition.
 *
 * MUST STAY IN SYNC with `packages/gateway/src/automation/watcher-condition-kinds.ts`, which is the
 * source of truth. It cannot be imported: `packages/ui` reaches the gateway over IPC only and never
 * imports gateway source (see the dependency rules in CLAUDE.md).
 */
export const CONDITION_TYPES = ["alert_fired", "incident_opened", "deploy_failed"] as const;
export type ConditionType = (typeof CONDITION_TYPES)[number];

/**
 * `incident_opened` is the default because it is the only condition with a live indexing connector
 * today: nothing indexes `item.type = 'alert'`, and `deploy_failed` needs CI-annotated deployments.
 */
export const DEFAULT_CONDITION_TYPE: ConditionType = "incident_opened";

/**
 * The engine reads `condition_json.filter` and evaluates nothing when it is absent, so an empty
 * `{}` would arm a watcher that can never fire. An empty `filter` means "any service".
 */
export const DEFAULT_CONDITION_JSON = '{ "filter": {} }';

/** The one action the engine performs: a notification. `watcher.create` refuses any other. */
export const WATCHER_ACTION_TYPE = "notify";
