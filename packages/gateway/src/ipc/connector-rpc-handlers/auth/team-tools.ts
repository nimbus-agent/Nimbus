/** `connector.auth` for chat, CI and incident tools: Discord, Jenkins and PagerDuty. */

import { writeConnectorSecret } from "../../../connectors/connector-vault.ts";
import { isPagerdutyFromEmail } from "../../../connectors/pagerduty-from-email.ts";
import type { LocalIndex } from "../../../index/local-index.ts";
import { stripTrailingSlashes } from "../../../string/strip-trailing-slashes.ts";
import type { NimbusVault } from "../../../vault/nimbus-vault.ts";
import { ConnectorRpcError } from "../../connector-rpc-shared.ts";
import { registerAndSucceed, verifyBeforeStore } from "../auth-verify.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "../context.ts";
import { aliasedStringField, extractStringField, PAT_TOKEN_FIELDS } from "./request-fields.ts";

export async function connectorAuthDiscord(
  rec: Record<string, unknown> | undefined,
  vault: NimbusVault,
  localIndex: LocalIndex,
): Promise<ConnectorRpcHit> {
  const opt =
    rec?.["discordOptIn"] === true ||
    rec?.["discordOptIn"] === "true" ||
    rec?.["discordOptIn"] === "1";
  if (!opt) {
    throw new ConnectorRpcError(
      -32602,
      "Discord is opt-in: use CLI `nimbus connector auth discord --token <bot_token> --enable`",
    );
  }
  const token = aliasedStringField(rec, PAT_TOKEN_FIELDS);
  if (token === "") {
    throw new ConnectorRpcError(-32602, "Missing bot token for discord");
  }
  await writeConnectorSecret(vault, "discord", "bot_token", token);
  await writeConnectorSecret(vault, "discord", "enabled", "1");
  return registerAndSucceed(localIndex, "discord");
}

export async function connectorAuthJenkins(
  ctx: ConnectorRpcHandlerContext,
): Promise<ConnectorRpcHit> {
  const baseRaw = ctx.rec?.["apiBaseUrl"] ?? ctx.rec?.["baseUrl"];
  const base =
    typeof baseRaw === "string" && baseRaw.trim() !== ""
      ? stripTrailingSlashes(baseRaw.trim())
      : "";
  if (base === "") {
    throw new ConnectorRpcError(
      -32602,
      "Jenkins requires --api-base <url> (e.g. https://ci.example/)",
    );
  }
  const userRaw = ctx.rec?.["username"];
  const user = extractStringField(userRaw);
  const token = aliasedStringField(ctx.rec, PAT_TOKEN_FIELDS);
  if (user === "") {
    throw new ConnectorRpcError(-32602, "Jenkins requires --username <jenkins_user>");
  }
  if (token === "") {
    throw new ConnectorRpcError(-32602, "Jenkins requires --token <api_token>");
  }
  const verified = await verifyBeforeStore(ctx, "jenkins", {
    base_url: base,
    username: user,
    api_token: token,
  });
  await writeConnectorSecret(ctx.vault, "jenkins", "base_url", base);
  await writeConnectorSecret(ctx.vault, "jenkins", "username", user);
  await writeConnectorSecret(ctx.vault, "jenkins", "api_token", token);
  return registerAndSucceed(ctx.localIndex, "jenkins", verified);
}

/**
 * PagerDuty: the REST API token, plus (optionally) `fromEmail`, the e-mail of a valid PagerDuty
 * user. PagerDuty requires it as the `From` header on every incident write, so without it the
 * connector reads but its writes refuse, and the model door does not offer them. A malformed
 * address is refused BEFORE anything is stored.
 */
export async function connectorAuthPagerduty(
  ctx: ConnectorRpcHandlerContext,
): Promise<ConnectorRpcHit> {
  const token = aliasedStringField(ctx.rec, PAT_TOKEN_FIELDS);
  if (token === "") {
    throw new ConnectorRpcError(-32602, "Missing API token for pagerduty");
  }
  const fromEmail = extractStringField(ctx.rec?.["fromEmail"]).trim();
  if (fromEmail !== "" && !isPagerdutyFromEmail(fromEmail)) {
    throw new ConnectorRpcError(
      -32602,
      "pagerduty fromEmail must be the e-mail address of a valid PagerDuty user",
    );
  }
  await writeConnectorSecret(ctx.vault, "pagerduty", "api_token", token);
  if (fromEmail !== "") {
    await writeConnectorSecret(ctx.vault, "pagerduty", "from_email", fromEmail);
  }
  // The child reads both values at spawn only: retire a running one so the next use respawns with these.
  ctx.connectorMesh?.restartPagerduty();
  return registerAndSucceed(ctx.localIndex, "pagerduty");
}
