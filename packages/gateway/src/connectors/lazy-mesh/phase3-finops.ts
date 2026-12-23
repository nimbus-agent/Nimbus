import { extensionProcessEnv } from "../../extensions/spawn-env.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { FLEXERA_ORG_ID_RE, parseFlexeraRegion } from "../_lib/flexera-token.ts";
import { readConnectorSecret } from "../connector-vault.ts";
import { FLEXERA_HOSTS } from "./finops-manifests.ts";
import {
  manifestForFirstParty,
  manifestWithExtraNetworkHosts,
  storedUrlHosts,
} from "./first-party-manifests.ts";
import { connectorSpawn } from "./keys.ts";
import type { ServerSpec } from "./slot.ts";
import { wrapServerSpec } from "./wrap-server-spec.ts";

/**
 * Vantage (Phase 10 FinOps FO2): the cost, recommendation, budget and anomaly alert connector, with
 * three budget writes since connectors 0.31.0 (HITL rows in `connector-writes/vantage-cost-rows.ts`;
 * the token needs the Write scope for them). A blank `vantage.api_token` registers nothing. The three optional keys (cost report, workspace, grouping)
 * reach the child only when stored, through `extensionProcessEnv` (I1), and the child is sandboxed
 * to the fixed host `api.vantage.sh` by `wrapServerSpec` (I15, static D10). The host is a vendor
 * constant: no wildcard and no owner-configured entry.
 */
export async function phase3AddVantageMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  const token = (await readConnectorSecret(vault, "vantage", "api_token"))?.trim() ?? "";
  if (token === "") {
    return;
  }
  const options = [
    ["VANTAGE_COST_REPORT_TOKEN", "cost_report_token"],
    ["VANTAGE_WORKSPACE_TOKEN", "workspace_token"],
    ["VANTAGE_GROUP_BY", "group_by"],
  ] as const;
  const values = await Promise.all(
    options.map(
      async ([, key]) => (await readConnectorSecret(vault, "vantage", key))?.trim() ?? "",
    ),
  );
  const optional: Record<string, string> = {};
  options.forEach(([envName], i) => {
    const value = values[i] ?? "";
    if (value !== "") {
      optional[envName] = value;
    }
  });
  servers["vantage"] = wrapServerSpec(
    {
      ...connectorSpawn("vantage"),
      env: extensionProcessEnv({ VANTAGE_API_TOKEN: token, ...optional }),
    },
    manifestForFirstParty("vantage"),
    sandboxCwd,
  );
}

/**
 * Kubernetes cost (Phase 10 FinOps, OR-S4-FINOPS): OpenCost and Kubecost run in the owner's own
 * cluster, so the one host the owner stored (`<service>.url`) is added to the sandbox as an
 * owner-configured entry, as for Argo CD (I15, static D10). A blank URL registers nothing; the
 * optional token reaches the child only when stored, through `extensionProcessEnv` (I1). Since
 * connectors 0.32.0 Kubecost also has three budget writes (HITL rows in
 * `connector-writes/kubecost-cost-rows.ts`); they reach the same one host and need no other key.
 */
async function addK8sCostMcp(
  service: "opencost" | "kubecost",
  envPrefix: "OPENCOST" | "KUBECOST",
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  const url = (await readConnectorSecret(vault, service, "url"))?.trim() ?? "";
  if (url === "") {
    return;
  }
  const token = (await readConnectorSecret(vault, service, "token"))?.trim() ?? "";
  const hosts = storedUrlHosts(service, url);
  servers[service] = wrapServerSpec(
    {
      ...connectorSpawn(service),
      env: extensionProcessEnv({
        [`${envPrefix}_URL`]: url,
        ...(token === "" ? {} : { [`${envPrefix}_TOKEN`]: token }),
      }),
    },
    manifestWithExtraNetworkHosts(service, hosts, { ownerConfigured: hosts }),
    sandboxCwd,
  );
}

export function phase3AddOpencostMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  return addK8sCostMcp("opencost", "OPENCOST", vault, servers, sandboxCwd);
}

export function phase3AddKubecostMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  return addK8sCostMcp("kubecost", "KUBECOST", vault, servers, sandboxCwd);
}

/**
 * CloudZero (connectors 0.33.0, tools only: owner ruling 2026-12-22, no syncable): ten reads and five
 * writes (HITL rows in `connector-writes/cloudzero-cost-rows.ts`). A blank `cloudzero.api_key`
 * registers nothing. The optional `cloudzero.test_key` reaches the child only when stored, through
 * `extensionProcessEnv` (I1), and turns on CloudZero's isolated test mode for views, budgets and
 * insights. The child is sandboxed to the fixed host `api.cloudzero.com` by `wrapServerSpec` (I15,
 * static D10): a vendor constant, no wildcard and no owner-configured entry.
 */
export async function phase3AddCloudzeroMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  const key = (await readConnectorSecret(vault, "cloudzero", "api_key"))?.trim() ?? "";
  if (key === "") {
    return;
  }
  const testKey = (await readConnectorSecret(vault, "cloudzero", "test_key"))?.trim() ?? "";
  servers["cloudzero"] = wrapServerSpec(
    {
      ...connectorSpawn("cloudzero"),
      env: extensionProcessEnv({
        CLOUDZERO_API_KEY: key,
        ...(testKey === "" ? {} : { CLOUDZERO_TEST_KEY: testKey }),
      }),
    },
    manifestForFirstParty("cloudzero"),
    sandboxCwd,
  );
}

/**
 * CloudHealth (connectors 0.36.0): eight reads and four writes (HITL rows in
 * `connector-writes/cloudhealth-cost.ts`), on the key the daily cost sync already uses
 * (`cloudhealth.api_key`). A blank key registers nothing. The child is sandboxed to CloudHealth's
 * REST and GraphQL hosts (I15, static D10): vendor constants, nothing owner-configured.
 */
export async function phase3AddCloudhealthMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  const key = (await readConnectorSecret(vault, "cloudhealth", "api_key"))?.trim() ?? "";
  if (key === "") {
    return;
  }
  servers["cloudhealth"] = wrapServerSpec(
    {
      ...connectorSpawn("cloudhealth"),
      env: extensionProcessEnv({ CLOUDHEALTH_API_KEY: key }),
    },
    manifestForFirstParty("cloudhealth"),
    sandboxCwd,
  );
}

/**
 * Flexera One (connectors 0.36.0): ten reads and four writes (HITL rows in
 * `connector-writes/flexera-cost.ts`), on the credentials the daily cost sync already uses. Without a
 * refresh token and a well-formed organization id, or with a stored region that is not us, eu or au,
 * it registers nothing. The child is sandboxed to the stored region's three hosts and no other
 * region's (I15, static D10): vendor constants, chosen by the region and never built from it.
 */
export async function phase3AddFlexeraMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  const token = (await readConnectorSecret(vault, "flexera", "refresh_token"))?.trim() ?? "";
  const orgId = (await readConnectorSecret(vault, "flexera", "org_id"))?.trim() ?? "";
  const region = parseFlexeraRegion(await readConnectorSecret(vault, "flexera", "region"));
  if (token === "" || !FLEXERA_ORG_ID_RE.test(orgId) || region === null) {
    return;
  }
  const base = manifestForFirstParty("flexera");
  servers["flexera"] = wrapServerSpec(
    {
      ...connectorSpawn("flexera"),
      env: extensionProcessEnv({
        FLEXERA_REFRESH_TOKEN: token,
        FLEXERA_ORG_ID: orgId,
        FLEXERA_REGION: region,
      }),
    },
    { ...base, permissions: { ...base.permissions, network: [...FLEXERA_HOSTS[region]] } },
    sandboxCwd,
  );
}
