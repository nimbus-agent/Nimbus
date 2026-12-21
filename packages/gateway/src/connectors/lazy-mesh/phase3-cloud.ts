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
import {
  awsRegionalHosts,
  isSafeRegion,
  loadAwsCreds,
  VERTEX_AI_DEFAULT_REGION,
} from "./phase3-shared.ts";
import type { ServerSpec } from "./slot.ts";
import { wrapServerSpec } from "./wrap-server-spec.ts";

function wrap(spec: ServerSpec, serviceId: string, sandboxCwd: string): ServerSpec {
  return wrapServerSpec(spec, manifestForFirstParty(serviceId), sandboxCwd);
}

/** The fixed hosts of the aws cost tools, whatever the stored region. */
export const AWS_COST_HOSTS: readonly string[] = Object.freeze([
  "ce.us-east-1.amazonaws.com",
  "cost-optimization-hub.us-east-1.amazonaws.com",
  "budgets.amazonaws.com",
]);
export async function phase3AddAwsMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  const creds = await loadAwsCreds(vault);
  if (!creds.ok) {
    return;
  }
  // The aws tools call ECS, Lambda and EC2 through the CLI, always at their regional endpoints. The
  // cost tools (connectors 0.28.0) call Cost Explorer and Cost Optimization Hub, which have one
  // endpoint each, in us-east-1 (the connector pins `--region us-east-1`), and Budgets, which is global.
  const awsManifest = manifestWithExtraNetworkHosts(
    "aws",
    [...awsRegionalHosts(creds.region, ["ecs", "lambda", "ec2"]), ...AWS_COST_HOSTS],
    { ownerConfigured: [] }, // a region template; the host name is built in code
  );
  servers["aws"] = wrapServerSpec(
    {
      ...connectorSpawn("aws"),
      env: extensionProcessEnv(creds.env),
    },
    awsManifest,
    sandboxCwd,
  );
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

export async function phase3AddBigqueryMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  // BigQuery (Tier-3, metadata-only) reuses the existing GCP credentials.
  const auth = await loadGcpAuthFromVault(vault);
  if (auth === null) {
    return;
  }
  const projectId = (await readConnectorSecret(vault, "gcp", "project_id"))?.trim() ?? "";
  servers["bigquery"] = wrap(
    {
      ...connectorSpawn("bigquery"),
      env: extensionProcessEnv({
        ...gcloudAuthEnv(auth),
        ...(projectId === "" ? {} : { BIGQUERY_PROJECT: projectId }),
      }),
    },
    "bigquery",
    sandboxCwd,
  );
}

export async function phase3AddAthenaMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  // Athena (Tier-3, metadata-only) reuses the existing AWS credentials.
  const creds = await loadAwsCreds(vault, "athena");
  if (!creds.ok) {
    return;
  }
  // Add the regional Athena endpoint host for the configured region — the
  // RFC-1123 validator rejects the `athena.*.amazonaws.com` wildcard, so the
  // concrete per-region host is added here (sts.amazonaws.com is the fixed base).
  const athenaManifest = manifestWithExtraNetworkHosts(
    "athena",
    awsRegionalHosts(creds.region, ["athena"]),
    { ownerConfigured: [] }, // a region template; the host name is built in code
  );
  servers["athena"] = wrapServerSpec(
    {
      ...connectorSpawn("athena"),
      env: extensionProcessEnv(creds.env),
    },
    athenaManifest,
    sandboxCwd,
  );
}

export async function phase3AddCloudwatchMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  // CloudWatch (Tier-3, metadata-only) reuses the existing AWS credentials.
  const creds = await loadAwsCreds(vault, "cloudwatch");
  if (!creds.ok) {
    return;
  }
  // Add the regional CloudWatch Logs endpoint host for the configured region —
  // the RFC-1123 validator rejects the `logs.*.amazonaws.com` wildcard, so the
  // concrete per-region host is added here (sts.amazonaws.com is the fixed base).
  const cloudwatchManifest = manifestWithExtraNetworkHosts(
    "cloudwatch",
    awsRegionalHosts(creds.region, ["logs"]),
    { ownerConfigured: [] }, // a region template; the host name is built in code
  );
  servers["cloudwatch"] = wrapServerSpec(
    {
      ...connectorSpawn("cloudwatch"),
      env: extensionProcessEnv(creds.env),
    },
    cloudwatchManifest,
    sandboxCwd,
  );
}

export async function phase3AddSagemakerMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  // SageMaker (Tier-3, metadata-only) reuses the existing AWS credentials.
  const creds = await loadAwsCreds(vault, "sagemaker");
  if (!creds.ok) {
    return;
  }
  // Add the regional SageMaker endpoint host for the configured region — the
  // RFC-1123 validator rejects the `api.sagemaker.*.amazonaws.com` wildcard, so
  // the concrete per-region host is added here (sts.amazonaws.com is the fixed
  // base).
  const sagemakerManifest = manifestWithExtraNetworkHosts(
    "sagemaker",
    awsRegionalHosts(creds.region, ["api.sagemaker"]),
    { ownerConfigured: [] }, // a region template; the host name is built in code
  );
  servers["sagemaker"] = wrapServerSpec(
    {
      ...connectorSpawn("sagemaker"),
      env: extensionProcessEnv(creds.env),
    },
    sagemakerManifest,
    sandboxCwd,
  );
}

export async function phase3AddCloudLoggingMcp(
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
): Promise<void> {
  // Cloud Logging (Tier-3, metadata-only) reuses the existing GCP credentials —
  // mirror phase3AddBigqueryMcp's gcp cred gate.
  const auth = await loadGcpAuthFromVault(vault);
  if (auth === null) {
    return;
  }
  const projectId = (await readConnectorSecret(vault, "gcp", "project_id"))?.trim() ?? "";
  servers["cloud_logging"] = wrap(
    {
      ...connectorSpawn("cloud-logging"),
      env: extensionProcessEnv({
        ...gcloudAuthEnv(auth),
        ...(projectId === "" ? {} : { GOOGLE_CLOUD_PROJECT: projectId }),
      }),
    },
    "cloud_logging",
    sandboxCwd,
  );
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
