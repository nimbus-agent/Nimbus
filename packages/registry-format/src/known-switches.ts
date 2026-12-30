/**
 * The yes/no settings of `nimbus.toml`, by table as `KNOWN_SETTINGS` names it. Their readers take
 * `true` and `false` only and keep the default for anything else, so `enforce_air_gap = "yes"` leaves
 * the air gap off. The gateway's `known-switches.derived.test.ts` runs the section loaders and fails
 * when one is missing here.
 */
export const KNOWN_SWITCHES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  access_review: ["aws"],
  automation: ["graph_conditions"],
  aws_security: ["guardduty", "security_hub"],
  briefing: ["enabled"],
  "briefing.deadlines": ["enabled"],
  briefs: ["enabled", "prefer_local"],
  chatops: ["enabled", "slack_enabled", "teams_enabled"],
  code_execution: ["enabled"],
  computer_use: ["enabled"],
  "cost.aws": ["cost_explorer"],
  decisions: ["enabled", "use_llm"],
  embedding: ["enabled", "pause_on_battery"],
  extensions: ["runtime"],
  federation: ["enabled", "mdns_enabled"],
  "filesystem.roots": ["code_index", "dependency_graph", "git_aware", "media_index"],
  finops: ["notify"],
  fleet: ["enabled", "allow_remote", "require_ac_power"],
  glossary: ["enabled", "use_llm"],
  "iac.drift": ["notify"],
  identity: ["enabled"],
  incident: ["enabled"],
  "incident.scribe": ["enabled"],
  lan: ["enabled"],
  llm: ["prefer_local", "enforce_air_gap"],
  "llm.remote.*": ["enabled"],
  mcp_sink: ["enabled"],
  memory: ["episodic", "recall_remote"],
  multimodal: ["enabled"],
  notifications: ["enabled"],
  "oncall.push": ["enabled"],
  ownership: ["enabled"],
  "posture.target.*": ["cluster"],
  premortem: ["enabled", "use_llm"],
  scim: ["enabled"],
  security: ["extended_patterns"],
  supply_chain: ["registries"],
  telemetry: ["enabled"],
  tool_generation: ["enabled"],
  tribal: ["enabled"],
  trivy: ["enabled", "offline"],
  updater: ["enabled", "check_on_startup", "auto_apply"],
  voice: ["enabled"],
  "watcher.anomaly": ["notify"],
  "watcher.chatops": ["enabled"],
});

const SWITCH_VALUE = /^(?:true|false)$/i;

export function isSwitch(header: string, key: string): boolean {
  return Object.hasOwn(KNOWN_SWITCHES, header) && KNOWN_SWITCHES[header]?.includes(key) === true;
}

/** Whether a reader of a yes/no setting takes `value`, written as it stands in the file. */
export function isSwitchValue(value: string): boolean {
  return SWITCH_VALUE.test(value.trim());
}
