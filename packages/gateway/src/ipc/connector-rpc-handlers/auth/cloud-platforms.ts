/** `connector.auth` for the cloud platforms and the infrastructure tooling around them. */

import { projectOfKeyFile } from "../../../connectors/_lib/gcp-key-file.ts";
import {
  deleteConnectorSecret,
  writeConnectorSecret,
} from "../../../connectors/connector-vault.ts";
import { GUARDDUTY_SERVICE_ID } from "../../../connectors/guardduty/threat-mapping.ts";
import { SECURITY_HUB_SERVICE_ID } from "../../../connectors/securityhub/hub-mapping.ts";
import type { LocalIndex } from "../../../index/local-index.ts";
import { clearSchedulerCursor } from "../../../sync/scheduler-store.ts";
import type { NimbusVault } from "../../../vault/nimbus-vault.ts";
import { ConnectorRpcError } from "../../connector-rpc-shared.ts";
import { registerAndSucceed } from "../auth-verify.ts";
import type { ConnectorRpcHit } from "../context.ts";
import { extractStringField, writeOrDeleteConnectorSecret } from "./request-fields.ts";

async function persistAwsAccessKeyPair(
  vault: NimbusVault,
  ak: string,
  sk: string,
  reg: string,
  prof: string,
): Promise<void> {
  if (reg === "" && prof === "") {
    throw new ConnectorRpcError(
      -32602,
      "AWS key pair requires a default region or profile (connector.auth aws --aws-region … or --aws-profile …)",
    );
  }
  await writeConnectorSecret(vault, "aws", "access_key_id", ak);
  await writeConnectorSecret(vault, "aws", "secret_access_key", sk);
  await writeOrDeleteConnectorSecret(vault, "aws", "default_region", reg);
  await writeOrDeleteConnectorSecret(vault, "aws", "profile", prof);
}

async function persistAwsProfileOnly(vault: NimbusVault, prof: string, reg: string): Promise<void> {
  await deleteConnectorSecret(vault, "aws", "access_key_id");
  await deleteConnectorSecret(vault, "aws", "secret_access_key");
  // A supplied region is KEPT: the lazy-mesh AWS spawn needs it for regional sandbox hosts
  // (`phase3-shared.ts` `loadAwsCreds`). It used to be deleted unconditionally, which silently
  // dropped `--aws-region` on `nimbus connector auth aws --aws-profile X --aws-region Y`.
  await writeOrDeleteConnectorSecret(vault, "aws", "default_region", reg);
  await writeConnectorSecret(vault, "aws", "profile", prof);
}

export async function connectorAuthAws(
  rec: Record<string, unknown> | undefined,
  vault: NimbusVault,
  localIndex: LocalIndex,
): Promise<ConnectorRpcHit> {
  const akRaw = rec?.["awsAccessKeyId"] ?? rec?.["accessKeyId"];
  const skRaw = rec?.["awsSecretAccessKey"] ?? rec?.["secretAccessKey"];
  const regRaw = rec?.["awsDefaultRegion"] ?? rec?.["defaultRegion"];
  const profRaw = rec?.["awsProfile"] ?? rec?.["profile"];
  const ak = typeof akRaw === "string" ? akRaw.trim() : "";
  const sk = typeof skRaw === "string" ? skRaw.trim() : "";
  const reg = typeof regRaw === "string" ? regRaw.trim() : "";
  const prof = typeof profRaw === "string" ? profRaw.trim() : "";

  const hasKeyPair = ak !== "" && sk !== "";
  if (hasKeyPair) {
    await persistAwsAccessKeyPair(vault, ak, sk, reg, prof);
  } else {
    if (prof === "") {
      throw new ConnectorRpcError(
        -32602,
        "Missing AWS credentials: access key + secret + region/profile, or profile-only (connector.auth aws …)",
      );
    }
    await persistAwsProfileOnly(vault, prof, reg);
  }
  // It may be another account: what these remember per Region is of the old one.
  for (const service of [GUARDDUTY_SERVICE_ID, SECURITY_HUB_SERVICE_ID]) {
    clearSchedulerCursor(localIndex.getDatabase(), service);
  }
  return registerAndSucceed(localIndex, "aws");
}

export async function connectorAuthAzure(
  rec: Record<string, unknown> | undefined,
  vault: NimbusVault,
  localIndex: LocalIndex,
): Promise<ConnectorRpcHit> {
  const tRaw = rec?.["azureTenantId"] ?? rec?.["tenantId"];
  const cRaw = rec?.["azureClientId"] ?? rec?.["clientId"];
  const sRaw = rec?.["azureClientSecret"] ?? rec?.["clientSecret"];
  const tenant = typeof tRaw === "string" ? tRaw.trim() : "";
  const clientId = typeof cRaw === "string" ? cRaw.trim() : "";
  const secret = typeof sRaw === "string" ? sRaw.trim() : "";
  if (tenant === "" || clientId === "" || secret === "") {
    throw new ConnectorRpcError(
      -32602,
      "Azure requires tenant id, client id, and client secret (connector.auth azure …)",
    );
  }
  await writeConnectorSecret(vault, "azure", "tenant_id", tenant);
  await writeConnectorSecret(vault, "azure", "client_id", clientId);
  await writeConnectorSecret(vault, "azure", "client_secret", secret);
  return registerAndSucceed(localIndex, "azure");
}

/**
 * The project a key file names, for a sign-in that gave none. Without a project the sync has nothing to ask for, so a
 * sign-in that ends without one is refused here, before anything is stored.
 */
async function requireKeyFileProject(keyPath: string): Promise<string> {
  const found = await projectOfKeyFile(keyPath);
  if (found.kind === "project") return found.id;
  throw new ConnectorRpcError(
    -32602,
    found.kind === "none"
      ? "The key file names no project, and GCP needs one: nimbus connector auth gcp --gcp-credentials-json <path> --gcp-project-id <id>"
      : "The gateway could not read a Google key file at that path. Check it, and give the full path.",
  );
}

/**
 * GCP has two auth modes. `authSource: "gcloud"` reuses the owner's own `gcloud auth login`
 * session (`GcpAuth`'s `gcloud` kind — see `_lib/gcp-auth.ts`) and needs only a project id; a key
 * path would WIN over it (`resolveGcpAuth`'s more-specific-wins rule), so any previously stored
 * one is deleted here to make gcloud mode actually take effect. Neither mode makes an outbound
 * request — this handler only writes Vault keys and registers the sync schedule — so there is
 * nothing for `verifyBeforeStoreWithScopes` to probe and no `sync`-class egress row to append.
 */
export async function connectorAuthGcp(
  rec: Record<string, unknown> | undefined,
  vault: NimbusVault,
  localIndex: LocalIndex,
): Promise<ConnectorRpcHit> {
  if (extractStringField(rec?.["authSource"]) === "gcloud") {
    const project = extractStringField(rec?.["gcpProjectId"] ?? rec?.["projectId"]);
    if (project === "") {
      throw new ConnectorRpcError(-32602, "gcloud login mode needs a GCP project id (projectId)");
    }
    // Three untransacted Vault ops — ordered so every INTERMEDIATE state is a valid old-or-new
    // configuration, and the only irreversible op (the delete) goes LAST. Writing auth_source then
    // project_id first means a failure after either leaves a configured key-mode setup untouched
    // (project_id merely written early has no effect until auth_source and the key are both gone);
    // only once both writes have succeeded is the key path deleted, so a failure never strands the
    // owner with gcloud mode half-configured and no key path to fall back to.
    await writeConnectorSecret(vault, "gcp", "auth_source", "gcloud");
    await writeConnectorSecret(vault, "gcp", "project_id", project);
    // A key path would WIN over auth_source (resolveGcpAuth), so it must go for this to take effect.
    await deleteConnectorSecret(vault, "gcp", "credentials_json_path");
    return registerAndSucceed(localIndex, "gcp");
  }

  const pathRaw = rec?.["gcpCredentialsJsonPath"] ?? rec?.["credentialsJsonPath"] ?? rec?.["path"];
  const path = extractStringField(pathRaw);
  if (path === "") {
    throw new ConnectorRpcError(
      -32602,
      "GCP requires a service account JSON key path (connector.auth gcp --gcp-credentials-json <path>)",
    );
  }
  const given = extractStringField(rec?.["gcpProjectId"] ?? rec?.["projectId"]);
  const project = given === "" ? await requireKeyFileProject(path) : given;
  await writeConnectorSecret(vault, "gcp", "credentials_json_path", path);
  await deleteConnectorSecret(vault, "gcp", "auth_source");
  await writeConnectorSecret(vault, "gcp", "project_id", project);
  const hit = registerAndSucceed(localIndex, "gcp");
  // The owner named no project, so the reply says which one will be read.
  return given === ""
    ? { kind: "hit", value: { ...(hit.value as object), keyFileProject: project } }
    : hit;
}

export async function connectorAuthIac(
  rec: Record<string, unknown> | undefined,
  vault: NimbusVault,
  localIndex: LocalIndex,
): Promise<ConnectorRpcHit> {
  const opt =
    rec?.["iacOptIn"] === true || rec?.["iacOptIn"] === "true" || rec?.["iacOptIn"] === "1";
  if (!opt) {
    throw new ConnectorRpcError(
      -32602,
      "IaC connector is opt-in: nimbus connector auth iac --enable",
    );
  }
  await writeConnectorSecret(vault, "iac", "enabled", "1");
  return registerAndSucceed(localIndex, "iac");
}

export async function connectorAuthKubernetes(
  rec: Record<string, unknown> | undefined,
  vault: NimbusVault,
  localIndex: LocalIndex,
): Promise<ConnectorRpcHit> {
  const pathRaw = rec?.["kubeconfigPath"] ?? rec?.["kubeconfig"] ?? rec?.["path"];
  const kubePath = extractStringField(pathRaw);
  if (kubePath === "") {
    throw new ConnectorRpcError(
      -32602,
      "Kubernetes requires kubeconfig path: connector.auth kubernetes --kubeconfig <path>",
    );
  }
  await writeConnectorSecret(vault, "kubernetes", "kubeconfig", kubePath);
  const ctxRaw = rec?.["context"];
  await writeOrDeleteConnectorSecret(vault, "kubernetes", "context", extractStringField(ctxRaw));
  return registerAndSucceed(localIndex, "kubernetes");
}
