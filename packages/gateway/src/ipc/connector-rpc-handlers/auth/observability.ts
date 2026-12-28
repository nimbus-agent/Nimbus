/** `connector.auth` for the observability services: Grafana, Sentry, New Relic and Datadog. */

import { writeConnectorSecret } from "../../../connectors/connector-vault.ts";
import type { LocalIndex } from "../../../index/local-index.ts";
import { stripTrailingSlashes } from "../../../string/strip-trailing-slashes.ts";
import type { NimbusVault } from "../../../vault/nimbus-vault.ts";
import { ConnectorRpcError } from "../../connector-rpc-shared.ts";
import { registerAndSucceed } from "../auth-verify.ts";
import type { ConnectorRpcHit } from "../context.ts";
import {
  aliasedStringField,
  extractStringField,
  PAT_TOKEN_FIELDS,
  writeOrDeleteConnectorSecret,
} from "./request-fields.ts";

export async function connectorAuthGrafana(
  rec: Record<string, unknown> | undefined,
  vault: NimbusVault,
  localIndex: LocalIndex,
): Promise<ConnectorRpcHit> {
  const baseRaw = rec?.["apiBaseUrl"] ?? rec?.["grafanaUrl"] ?? rec?.["url"];
  const base =
    typeof baseRaw === "string" && baseRaw.trim() !== ""
      ? stripTrailingSlashes(baseRaw.trim())
      : "";
  const token = aliasedStringField(rec, PAT_TOKEN_FIELDS);
  if (base === "") {
    throw new ConnectorRpcError(
      -32602,
      "Grafana requires base URL (connector.auth grafana --api-base https://grafana.example/)",
    );
  }
  if (token === "") {
    throw new ConnectorRpcError(
      -32602,
      "Grafana requires an API token (connector.auth grafana --token …)",
    );
  }
  await writeConnectorSecret(vault, "grafana", "url", base);
  await writeConnectorSecret(vault, "grafana", "api_token", token);
  return registerAndSucceed(localIndex, "grafana");
}

export async function connectorAuthSentry(
  rec: Record<string, unknown> | undefined,
  vault: NimbusVault,
  localIndex: LocalIndex,
): Promise<ConnectorRpcHit> {
  const token = aliasedStringField(rec, PAT_TOKEN_FIELDS);
  const orgRaw = rec?.["sentryOrgSlug"] ?? rec?.["orgSlug"];
  const org = extractStringField(orgRaw);
  if (token === "" || org === "") {
    throw new ConnectorRpcError(
      -32602,
      "Sentry requires auth token and org slug (connector.auth sentry --token … --sentry-org …)",
    );
  }
  await writeConnectorSecret(vault, "sentry", "auth_token", token);
  await writeConnectorSecret(vault, "sentry", "org_slug", org);
  const urlRaw = rec?.["sentryUrl"] ?? rec?.["apiBaseUrl"];
  const surl =
    typeof urlRaw === "string" && urlRaw.trim() !== "" ? stripTrailingSlashes(urlRaw.trim()) : "";
  await writeOrDeleteConnectorSecret(vault, "sentry", "url", surl);
  return registerAndSucceed(localIndex, "sentry");
}

export async function connectorAuthNewrelic(
  rec: Record<string, unknown> | undefined,
  vault: NimbusVault,
  localIndex: LocalIndex,
): Promise<ConnectorRpcHit> {
  const token = aliasedStringField(rec, PAT_TOKEN_FIELDS);
  if (token === "") {
    throw new ConnectorRpcError(
      -32602,
      "New Relic requires a user API key (connector.auth newrelic --token …)",
    );
  }
  await writeConnectorSecret(vault, "newrelic", "api_key", token);
  const acctRaw = rec?.["newrelicAccountId"] ?? rec?.["accountId"];
  const acct = extractStringField(acctRaw);
  await writeOrDeleteConnectorSecret(vault, "newrelic", "account_id", acct);
  return registerAndSucceed(localIndex, "newrelic");
}

export async function connectorAuthDatadog(
  rec: Record<string, unknown> | undefined,
  vault: NimbusVault,
  localIndex: LocalIndex,
): Promise<ConnectorRpcHit> {
  const apiRaw = rec?.["datadogApiKey"] ?? rec?.["apiKey"];
  const appRaw = rec?.["datadogAppKey"] ?? rec?.["appKey"];
  const api = extractStringField(apiRaw);
  const app = extractStringField(appRaw);
  if (api === "" || app === "") {
    throw new ConnectorRpcError(
      -32602,
      "Datadog requires API key and application key (connector.auth datadog …)",
    );
  }
  await writeConnectorSecret(vault, "datadog", "api_key", api);
  await writeConnectorSecret(vault, "datadog", "app_key", app);
  const siteRaw = rec?.["datadogSite"] ?? rec?.["site"];
  const site = extractStringField(siteRaw);
  await writeOrDeleteConnectorSecret(vault, "datadog", "site", site);
  return registerAndSucceed(localIndex, "datadog");
}
