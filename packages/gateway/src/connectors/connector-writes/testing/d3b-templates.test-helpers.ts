import { CONNECTOR_WRITE_ROWS } from "../index.ts";
import type { ConnectorWriteRow } from "../types.ts";

export const IDS = [
  "vercel_deployment_redeploy",
  "vercel_deployment_promote",
  "netlify_build_trigger",
  "bitrise_build_trigger",
  "codemagic_build_trigger",
  "testflight_build_distribute",
  "firebase_app_distribution_distribute",
] as const;
export type Id = (typeof IDS)[number];

export const MIN: Readonly<Record<Id, Record<string, unknown>>> = {
  vercel_deployment_redeploy: { deploymentId: "dpl_abcdefgh12345678", target: "production" },
  vercel_deployment_promote: { projectId: "prj_0123456789abcdef", deploymentId: "dpl_new00000001" },
  netlify_build_trigger: { siteId: "11111111-2222-3333-4444-555555555555", branch: "feature-x" },
  bitrise_build_trigger: {
    appSlug: "app-slug-1234abcd",
    branch: "release/1.2",
    workflow: "deploy",
  },
  codemagic_build_trigger: { appId: "5f0000000000000000000abc", workflowId: "ios", branch: "main" },
  testflight_build_distribute: {
    appId: "1234567890",
    buildId: "b-0000-1111-2222-3333",
    betaGroupIds: ["g-int", "g-ext"],
  },
  firebase_app_distribution_distribute: {
    appId: "1:123456789:android:abc",
    releaseId: "rel_1",
    groupAliases: ["qa"],
  },
};

export function rowOf(toolId: string): ConnectorWriteRow {
  const r = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === toolId);
  if (r === undefined) throw new Error(`no row ${toolId}`);
  return r;
}

export const mcp = (data: unknown) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
