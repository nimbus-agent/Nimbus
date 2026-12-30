// `connector.auth azure_devops`: an organization and a personal access token for it. Azure DevOps is asked who the token
// belongs to and whether it may read tickets, list projects and read code (one egress row first, I29); the three values are stored together.

import {
  AdoNotAllowed,
  isHttpFailure,
  lookUpTokenOwner,
  parseOrg,
  type Refused,
  SIGN_IN_WHAT,
  type TokenOwner,
} from "../../connectors/azure-devops-sync.ts";
import {
  deleteConnectorSecret,
  readConnectorSecret,
  writeConnectorSecret,
} from "../../connectors/connector-vault.ts";
import { getConnectorHealth, transitionHealth } from "../../connectors/health.ts";
import { clearWorkSnapshot } from "../../index/work-snapshot-store.ts";
import { loadSchedulerState, setNextSyncAt } from "../../sync/scheduler-store.ts";
import { UnauthenticatedError } from "../../sync/types.ts";
import { ConnectorRpcError } from "../connector-rpc-shared.ts";
import { appendProbeRow, registerAndSucceed } from "./auth-verify.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "./context.ts";

const SERVICE_ID = "azure_devops";

const NOT_ACCEPTED =
  "Azure DevOps did not accept this token for the organization: it may be mistyped, expired, or made for another one.";
const RIGHTS =
  "It needs the rights Work Items (Read) and Project and Team (Read), and also Code (Read) for pull requests and Build (Read) for builds.";

function missing({ project, pullRequests, builds }: Refused): string {
  const things = [...(pullRequests ? ["pull requests"] : []), ...(builds ? ["builds"] : [])];
  const rights = [...(pullRequests ? ["Code (Read)"] : []), ...(builds ? ["Build (Read)"] : [])];
  const [right, it] = rights.length === 1 ? ["right", "it"] : ["rights", "them"];
  return `Nimbus could not read ${things.join(" and ")} with this token (asked in the project ${project}); it reads tickets either way. If the token lacks the ${right} ${rights.join(" and ")}, sign in again with one that has ${it}.`;
}

function refuse(message: string): never {
  throw new ConnectorRpcError(-32602, `${message} Nothing was stored.`);
}

function textOf(ctx: ConnectorRpcHandlerContext, ...keys: string[]): string {
  const found = keys.map((k) => ctx.rec?.[k]).find((v) => typeof v === "string");
  return typeof found === "string" ? found.trim() : "";
}

function orgOf(raw: string): string {
  if (raw === "") refuse("Azure DevOps needs the organization (--org <name or address>).");
  const parsed = parseOrg(raw);
  if (parsed.ok) return parsed.org;
  return refuse(
    parsed.reason === "server"
      ? "That address is not one of dev.azure.com. Azure DevOps Server, installed on your own machines, is not supported."
      : "That is not the name of an Azure DevOps organization. It is the first part behind https://dev.azure.com/.",
  );
}

/** Which failure the owner can do something about. The thrown text itself is not passed on. */
function whyNot(err: unknown, org: string): string {
  if (err instanceof UnauthenticatedError) return NOT_ACCEPTED;
  if (err instanceof AdoNotAllowed) return `The token may not do this. ${RIGHTS}`;
  return isHttpFailure(err, SIGN_IN_WHAT, 404)
    ? `Azure DevOps knows no organization called ${org}.`
    : "Azure DevOps could not be asked who this token belongs to.";
}

async function confirm(
  ctx: ConnectorRpcHandlerContext,
  org: string,
  token: string,
): Promise<Extract<TokenOwner, { kind: "ok" }>> {
  appendProbeRow(ctx, SERVICE_ID);
  const owner = await lookUpTokenOwner({ org, token }, ctx.azureDevopsFetch).catch((err: unknown) =>
    refuse(whyNot(err, org)),
  );
  switch (owner.kind) {
    case "ok":
      return owner;
    case "anonymous":
      return refuse(NOT_ACCEPTED);
    case "no_ticket_right":
      return refuse(`The token may not read tickets. ${RIGHTS}`);
    case "no_project_right":
      return refuse(`The token may not list the projects. ${RIGHTS}`);
    case "unnamed":
      return refuse("Azure DevOps did not say who this token belongs to.");
  }
}

/** What belongs to the user or organization signed in before does not apply to another one. */
function forgetPreviousSignIn(ctx: ConnectorRpcHandlerContext): void {
  const db = ctx.localIndex.getDatabase();
  // Never registered: nothing was kept.
  if (loadSchedulerState(db, SERVICE_ID) === null) return;
  ctx.localIndex.clearConnectorSyncCursor(SERVICE_ID);
  clearWorkSnapshot(db, SERVICE_ID);
  setNextSyncAt(db, SERVICE_ID, Date.now());
  if (getConnectorHealth(db, SERVICE_ID).state === "rate_limited") {
    transitionHealth(db, SERVICE_ID, { type: "reauthenticated" });
  }
}

export async function connectorAuthAzureDevops(
  ctx: ConnectorRpcHandlerContext,
): Promise<ConnectorRpcHit> {
  const org = orgOf(textOf(ctx, "org"));
  const token = textOf(ctx, "personalAccessToken", "token");
  if (token === "") refuse("Azure DevOps needs a personal access token (--token <t>).");
  const { userId, refused } = await confirm(ctx, org, token);

  const { vault } = ctx;
  const before = {
    org: await readConnectorSecret(vault, SERVICE_ID, "org"),
    userId: await readConnectorSecret(vault, SERVICE_ID, "user_id"),
  };
  // The token goes first and returns last: in between, the connector is not configured, and a break never leaves one
  // organization's token beside another's name.
  await deleteConnectorSecret(vault, SERVICE_ID, "token");
  // Before the new identity is stored: a sign-in cut off here is seen as a change by the next one.
  if (before.org !== org || before.userId !== userId) forgetPreviousSignIn(ctx);
  await writeConnectorSecret(vault, SERVICE_ID, "org", org);
  await writeConnectorSecret(vault, SERVICE_ID, "user_id", userId);
  await writeConnectorSecret(vault, SERVICE_ID, "token", token);
  const hit = registerAndSucceed(ctx.localIndex, SERVICE_ID, "verified");
  if (refused === null) return hit;
  return { ...hit, value: { ...(hit.value as object), note: missing(refused) } };
}
