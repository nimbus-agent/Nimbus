import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { installedConnectorsPackageRoot } from "../../testing/connector-write-registrations.ts";
import { CONNECTOR_WRITE_ROWS } from "../index.ts";
import type { ConnectorWriteRow } from "../types.ts";

export const C3_ROWS = [
  "launchdarkly_flag_toggle",
  "launchdarkly_flag_rollout_set",
  "flagsmith_feature_state_set",
  "jira_ops_alert_acknowledge",
  "jira_ops_alert_close",
] as const;
export type C3Row = (typeof C3_ROWS)[number];

/** The 0.6.0 input-schema keys the installed source declares for each row (sorted). The rollout
 *  list also carries the nested `percent` and `variationId`: `declaredInputKeys` over-reads nested
 *  object keys (as it did for GitLab in C2), so the TEMPLATE keys are the four top-level ones. */
export const DECLARED_KEYS: Readonly<Record<C3Row, readonly string[]>> = {
  launchdarkly_flag_toggle: ["environmentKey", "flagKey", "on", "projectKey"],
  launchdarkly_flag_rollout_set: [
    "environmentKey",
    "flagKey",
    "percent",
    "projectKey",
    "variationId",
    "weights",
  ],
  flagsmith_feature_state_set: ["enabled", "environmentKey", "featureId", "value"],
  jira_ops_alert_acknowledge: ["alertId"],
  jira_ops_alert_close: ["alertId"],
};

/** The top-level keys each template names (what the model supplies). */
export const TEMPLATE_KEYS: Readonly<Record<C3Row, readonly string[]>> = {
  ...DECLARED_KEYS,
  launchdarkly_flag_rollout_set: ["environmentKey", "flagKey", "projectKey", "weights"],
};

/** The reader tool of each row, the keys that tool's own schema declares (what `args` sends) and
 *  the extra write keys the select (and guard) read, declared in `argKeys` but never sent. */
export const READERS: Readonly<
  Record<
    C3Row,
    {
      readonly tool: string;
      readonly keys: readonly string[];
      readonly extra: readonly string[];
    }
  >
> = {
  launchdarkly_flag_toggle: {
    tool: "launchdarkly_flag_state_get",
    keys: ["environmentKey", "flagKey", "projectKey"],
    extra: ["on"],
  },
  launchdarkly_flag_rollout_set: {
    tool: "launchdarkly_flag_state_get",
    keys: ["environmentKey", "flagKey", "projectKey"],
    extra: ["weights"],
  },
  flagsmith_feature_state_set: {
    tool: "flagsmith_feature_state_get",
    keys: ["environmentKey", "featureId"],
    extra: ["enabled", "value"],
  },
  jira_ops_alert_acknowledge: { tool: "jira_ops_alert_get", keys: ["alertId"], extra: [] },
  jira_ops_alert_close: { tool: "jira_ops_alert_get", keys: ["alertId"], extra: [] },
};

// The connector's own projection of a LaunchDarkly flag (`projectFlagState`), so a fixture cannot
// drift from the writer.
const flagStateModule = (await import(
  pathToFileURL(
    join(installedConnectorsPackageRoot(), "connectors", "launchdarkly", "src", "flag-state.ts"),
  ).href
)) as {
  projectFlagState(
    raw: unknown,
    ids: { projectKey: string; flagKey: string; environmentKey: string },
  ): Record<string, unknown>;
};

const RAW_FLAG = {
  key: "new-checkout",
  _version: 3,
  archived: false,
  variations: [
    { _id: "v-a", name: "Control", value: false },
    { _id: "v-b", name: "Treatment", value: true },
  ],
  environments: {
    production: {
      on: true,
      version: 12,
      offVariation: 0,
      fallthrough: {
        rollout: {
          variations: [
            { variation: 0, weight: 50000 },
            { variation: 1, weight: 50000 },
          ],
        },
      },
    },
    staging: { on: false, version: 4, offVariation: 0, fallthrough: { variation: 1 } },
  },
};

export function ldState(
  environmentKey = "production",
  mutate: (raw: typeof RAW_FLAG) => unknown = (r) => r,
): Record<string, unknown> {
  return flagStateModule.projectFlagState(mutate(structuredClone(RAW_FLAG)), {
    projectKey: "default",
    flagKey: "new-checkout",
    environmentKey,
  });
}

export const CLEAN: Readonly<Record<C3Row, Record<string, unknown>>> = {
  launchdarkly_flag_toggle: {
    projectKey: "default",
    flagKey: "new-checkout",
    environmentKey: "production",
    on: false,
  },
  launchdarkly_flag_rollout_set: {
    projectKey: "default",
    flagKey: "new-checkout",
    environmentKey: "production",
    weights: [
      { variationId: "v-a", percent: 40 },
      { variationId: "v-b", percent: 60 },
    ],
  },
  flagsmith_feature_state_set: { environmentKey: "env-key-1", featureId: 42, enabled: true },
  jira_ops_alert_acknowledge: { alertId: "abc-123" },
  jira_ops_alert_close: { alertId: "abc-123" },
};

export function rowOf(toolId: string): ConnectorWriteRow {
  const r = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === toolId);
  if (r === undefined) throw new Error(`no row ${toolId}`);
  return r;
}
export const mcp = (value: unknown) => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
});
export const fieldMap = (
  fields: readonly { label: string; value: string }[],
): Record<string, string> => Object.fromEntries(fields.map((f) => [f.label, f.value]));
