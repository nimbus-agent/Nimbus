// `connector.auth monday`: a personal API token. monday is asked once who it belongs to (one egress
// row first, I29), and the token, the user id and the account address are stored together.

import {
  deleteConnectorSecret,
  readConnectorSecret,
  writeConnectorSecret,
} from "../../connectors/connector-vault.ts";
import { getConnectorHealth, transitionHealth } from "../../connectors/health.ts";
import { lookUpMondayAccount, type MondayAccount } from "../../connectors/monday-sync.ts";
import { deleteCallBudget } from "../../index/connector-call-budget-store.ts";
import { clearWorkSnapshot } from "../../index/work-snapshot-store.ts";
import { setNextSyncAt } from "../../sync/scheduler-store.ts";
import { UnauthenticatedError } from "../../sync/types.ts";
import { ConnectorRpcError } from "../connector-rpc-shared.ts";
import { appendProbeRow, registerAndSucceed } from "./auth-verify.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "./context.ts";

async function confirmToken(
  ctx: ConnectorRpcHandlerContext,
  token: string,
): Promise<MondayAccount> {
  appendProbeRow(ctx, "monday");
  let account: MondayAccount | null;
  try {
    account = await lookUpMondayAccount(token, ctx.mondayFetch);
  } catch (err) {
    // The thrown text is monday's own reply, so none of it is passed on.
    throw new ConnectorRpcError(
      -32602,
      err instanceof UnauthenticatedError
        ? "monday.com refused the API token. Nothing was stored."
        : "monday.com could not be asked who this token belongs to. Nothing was stored.",
    );
  }
  if (account === null) {
    throw new ConnectorRpcError(
      -32602,
      "monday.com did not name a user and an account address for this token. Nothing was stored.",
    );
  }
  return account;
}

/** What belongs to the user or account signed in before does not apply to another one. */
function forgetPreviousAccount(ctx: ConnectorRpcHandlerContext): void {
  const db = ctx.localIndex.getDatabase();
  ctx.localIndex.clearConnectorSyncCursor("monday");
  deleteCallBudget(db, "monday");
  clearWorkSnapshot(db, "monday");
  setNextSyncAt(db, "monday", Date.now());
  if (getConnectorHealth(db, "monday").state === "rate_limited") {
    transitionHealth(db, "monday", { type: "reauthenticated" });
  }
}

export async function connectorAuthMonday(
  ctx: ConnectorRpcHandlerContext,
): Promise<ConnectorRpcHit> {
  const raw = ctx.rec?.["personalAccessToken"] ?? ctx.rec?.["token"];
  const token = typeof raw === "string" ? raw.trim() : "";
  if (token === "") {
    throw new ConnectorRpcError(-32602, "monday.com requires a personal API token (--token <t>)");
  }
  const account = await confirmToken(ctx, token);
  const userId = await readConnectorSecret(ctx.vault, "monday", "user_id");
  const baseUrl = await readConnectorSecret(ctx.vault, "monday", "base_url");
  // The token goes first and returns last: in between, the connector is not configured.
  await deleteConnectorSecret(ctx.vault, "monday", "api_token");
  await writeConnectorSecret(ctx.vault, "monday", "user_id", account.userId);
  await writeConnectorSecret(ctx.vault, "monday", "base_url", account.baseUrl);
  await writeConnectorSecret(ctx.vault, "monday", "api_token", token);
  const changed = userId !== account.userId || baseUrl !== account.baseUrl;
  ctx.localIndex.markConnectorReauthenticated("monday");
  ctx.connectorMesh?.restartMonday();
  const hit = registerAndSucceed(ctx.localIndex, "monday", "verified");
  if (changed) forgetPreviousAccount(ctx);
  return hit;
}
