/** `connector.auth` for the source forges GitLab and Bitbucket. GitHub stays beside the handler table in `auth.ts`. */

import {
  deleteConnectorSecret,
  writeConnectorSecret,
} from "../../../connectors/connector-vault.ts";
import {
  GITLAB_API_BASE_RULE,
  GITLAB_DEFAULT_API_BASE,
  resolveGitlabApiBase,
} from "../../../connectors/gitlab-api-base.ts";
import { stripTrailingSlashes } from "../../../string/strip-trailing-slashes.ts";
import { ConnectorRpcError } from "../../connector-rpc-shared.ts";
import { registerAndSucceed, verifyBeforeStore } from "../auth-verify.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "../context.ts";
import { aliasedStringField, extractStringField, PAT_TOKEN_FIELDS } from "./request-fields.ts";

export async function connectorAuthGitlab(
  ctx: ConnectorRpcHandlerContext,
): Promise<ConnectorRpcHit> {
  const token = aliasedStringField(ctx.rec, PAT_TOKEN_FIELDS);
  if (token === "") {
    throw new ConnectorRpcError(-32602, "Missing personalAccessToken for gitlab");
  }
  const baseRaw = ctx.rec?.["apiBaseUrl"] ?? ctx.rec?.["api_base"];
  const hasCustomBase = typeof baseRaw === "string" && baseRaw.trim() !== "";
  const normalizedBase = hasCustomBase
    ? stripTrailingSlashes((baseRaw as string).trim())
    : GITLAB_DEFAULT_API_BASE;
  // Before the probe, which already sends the token to this base.
  if (resolveGitlabApiBase(normalizedBase) === null) {
    throw new ConnectorRpcError(
      -32602,
      `Invalid GitLab URL: ${GITLAB_API_BASE_RULE}. Nothing was stored.`,
    );
  }
  const verified = await verifyBeforeStore(ctx, "gitlab", {
    pat: token,
    api_base: normalizedBase,
  });
  await writeConnectorSecret(ctx.vault, "gitlab", "pat", token);
  // Keyed on whether a base was SUPPLIED, not on the normalized value as
  // `writeOrDeleteConnectorSecret` is: an `apiBaseUrl` of "/" normalizes to "" and is
  // stored as "", where that helper would delete the key.
  if (hasCustomBase) {
    await writeConnectorSecret(ctx.vault, "gitlab", "api_base", normalizedBase);
  } else {
    await deleteConnectorSecret(ctx.vault, "gitlab", "api_base");
  }
  return registerAndSucceed(ctx.localIndex, "gitlab", verified);
}

export async function connectorAuthBitbucket(
  ctx: ConnectorRpcHandlerContext,
): Promise<ConnectorRpcHit> {
  const userRaw = ctx.rec?.["bitbucketUsername"] ?? ctx.rec?.["username"];
  const user = extractStringField(userRaw);
  const token = aliasedStringField(ctx.rec, PAT_TOKEN_FIELDS);
  if (user === "") {
    throw new ConnectorRpcError(
      -32602,
      "Missing email for bitbucket (the Atlassian account email)",
    );
  }
  if (token === "") {
    throw new ConnectorRpcError(-32602, "Missing API token for bitbucket (use token field)");
  }
  const verified = await verifyBeforeStore(ctx, "bitbucket", { email: user, api_token: token });
  await writeConnectorSecret(ctx.vault, "bitbucket", "email", user);
  await writeConnectorSecret(ctx.vault, "bitbucket", "api_token", token);
  return registerAndSucceed(ctx.localIndex, "bitbucket", verified);
}
