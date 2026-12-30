import { extensionProcessEnv } from "../../extensions/spawn-env.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { gcloudAuthEnv, loadGcpAuthFromVault } from "../_lib/gcp-auth.ts";
import { readConnectorSecret } from "../connector-vault.ts";
import {
  manifestForFirstParty,
  manifestWithExtraNetworkHosts,
  warnRegionRefused,
} from "./first-party-manifests.ts";
import { connectorSpawn } from "./keys.ts";
import { isSafeRegion, VERTEX_AI_DEFAULT_REGION } from "./phase3-shared.ts";
import type { ServerSpec } from "./slot.ts";
import { wrapServerSpec } from "./wrap-server-spec.ts";

function wrap(spec: ServerSpec, serviceId: string, sandboxCwd: string): ServerSpec {
  return wrapServerSpec(spec, manifestForFirstParty(serviceId), sandboxCwd);
}

/**
 * The fixed hosts of the gcp cost tools (connectors 0.30.0): the BigQuery billing export, Cloud
 * Billing budgets and Recommender, each global. The token exchange is `oauth2.googleapis.com`,
 * already in the gcp manifest.
 */
export const GCP_COST_HOSTS: readonly string[] = Object.freeze([
  "bigquery.googleapis.com",
  "billingbudgets.googleapis.com",
  "recommender.googleapis.com",
]);

export async function phase3AddAzureMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  const azT = (await readConnectorSecret(vault, "azure", "tenant_id"))?.trim() ?? "";
  const azC = (await readConnectorSecret(vault, "azure", "client_id"))?.trim() ?? "";
  const azS = (await readConnectorSecret(vault, "azure", "client_secret"))?.trim() ?? "";
  if (azT === "" || azC === "" || azS === "") {
    return;
  }
  servers["azure"] = wrap(
    {
      ...connectorSpawn("azure"),
      env: extensionProcessEnv({
        AZURE_TENANT_ID: azT,
        AZURE_CLIENT_ID: azC,
        AZURE_CLIENT_SECRET: azS,
      }),
    },
    "azure",
    sandboxCwd,
  );
}

export async function phase3AddGcpMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  const auth = await loadGcpAuthFromVault(vault);
  if (auth === null) {
    return;
  }
  // `gcloud run` calls `<region>-run.googleapis.com` for the region a tool call names. The stored
  // region is the one that can be known here.
  const region = (await readConnectorSecret(vault, "gcp", "region"))?.trim() ?? "";
  if (region !== "" && !isSafeRegion(region)) warnRegionRefused("gcp");
  const gcpManifest = manifestWithExtraNetworkHosts(
    "gcp",
    [...(isSafeRegion(region) ? [`${region}-run.googleapis.com`] : []), ...GCP_COST_HOSTS],
    { ownerConfigured: [] }, // a region template; the host name is built in code
  );
  servers["gcp"] = wrapServerSpec(
    {
      ...connectorSpawn("gcp"),
      env: extensionProcessEnv({ ...gcloudAuthEnv(auth) }),
    },
    gcpManifest,
    sandboxCwd,
  );
}

/**
 * A metadata-only connector over `gcloud`, on the existing GCP credentials, told the stored project
 * in the variable it reads.
 */
async function addGcpProjectServer(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
  spec: {
    readonly serviceId: string;
    readonly script: string;
    readonly projectVariable: string;
  },
): Promise<void> {
  const auth = await loadGcpAuthFromVault(vault);
  if (auth === null) {
    return;
  }
  const projectId = (await readConnectorSecret(vault, "gcp", "project_id"))?.trim() ?? "";
  servers[spec.serviceId] = wrap(
    {
      ...connectorSpawn(spec.script),
      env: extensionProcessEnv({
        ...gcloudAuthEnv(auth),
        ...(projectId === "" ? {} : { [spec.projectVariable]: projectId }),
      }),
    },
    spec.serviceId,
    sandboxCwd,
  );
}

export async function phase3AddBigqueryMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  // BigQuery (Tier-3, metadata-only) reuses the existing GCP credentials.
  await addGcpProjectServer(vault, servers, sandboxCwd, {
    serviceId: "bigquery",
    script: "bigquery",
    projectVariable: "BIGQUERY_PROJECT",
  });
}

export async function phase3AddCloudLoggingMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  // Cloud Logging (Tier-3, metadata-only) reuses the existing GCP credentials.
  await addGcpProjectServer(vault, servers, sandboxCwd, {
    serviceId: "cloud_logging",
    script: "cloud-logging",
    projectVariable: "GOOGLE_CLOUD_PROJECT",
  });
}

export async function phase3AddVertexAiMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  // Vertex AI (Tier-3, metadata-only) reuses the existing GCP credentials —
  // mirror phase3AddCloudLoggingMcp's gcp cred gate.
  const auth = await loadGcpAuthFromVault(vault);
  if (auth === null) {
    return;
  }
  const projectId = (await readConnectorSecret(vault, "gcp", "project_id"))?.trim() ?? "";
  // Region is an OPTIONAL non-secret gcp config key; default to us-central1.
  // Vertex AI is regional — the per-region host `<region>-aiplatform.googleapis.com`
  // is added to the manifest at spawn-time. The base aiplatform.googleapis.com host
  // is in the static manifest; the RFC-1123 validator rejects a `*-aiplatform...`
  // wildcard, so the concrete per-region host is merged in here.
  const rawRegion = (await readConnectorSecret(vault, "gcp", "region"))?.trim() ?? "";
  const region = rawRegion === "" ? VERTEX_AI_DEFAULT_REGION : rawRegion;
  const safeRegion = isSafeRegion(region) ? region : VERTEX_AI_DEFAULT_REGION;
  if (rawRegion !== "" && !isSafeRegion(rawRegion)) warnRegionRefused("vertex_ai");
  const manifest = manifestWithExtraNetworkHosts(
    "vertex_ai",
    [`${safeRegion}-aiplatform.googleapis.com`],
    { ownerConfigured: [] },
  ); // a region template; the host name is built in code
  servers["vertex_ai"] = wrapServerSpec(
    {
      ...connectorSpawn("vertex-ai"),
      env: extensionProcessEnv({
        ...gcloudAuthEnv(auth),
        VERTEX_AI_REGION: safeRegion,
        ...(projectId === "" ? {} : { GOOGLE_CLOUD_PROJECT: projectId }),
      }),
    },
    manifest,
    sandboxCwd,
  );
}
