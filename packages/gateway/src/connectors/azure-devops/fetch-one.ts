/**
 * Opening one ticket by its address, `https://dev.azure.com/<organization>/<project>/_workitems/edit/<id>`. Only the
 * signed-in organization's, only a project the owner lets Nimbus read, and the row is written as the sync writes it.
 */

import type { AzureDevopsConfig } from "../../config/azure-devops-toml.ts";
import type { StrictConfig } from "../../config/strict-section.ts";
import { itemPrimaryKey } from "../../index/item-key.ts";
import {
  FETCH_ONE_TIMEOUT_MS,
  type FetchMissReason,
  type FetchOneResult,
  RateLimitError,
  type SyncContext,
  UnauthenticatedError,
} from "../../sync/types.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { readConnectorSecret } from "../connector-vault.ts";
import { extractRecords, stringField } from "../unknown-record.ts";
import { isElsewhere } from "./changes.ts";
import { type AdoProject, upsertTicket } from "./item-row.ts";
import { ticketAddress } from "./org.ts";
import {
  type AdoAsk,
  type AdoFetch,
  AdoNotAllowed,
  adoRequest,
  isHttpFailure,
  isUnreachable,
} from "./request.ts";
import { type TypesMemory, typesOf } from "./run.ts";

const SERVICE_ID = "azure_devops";
const WHAT = "Azure DevOps ticket";

export type FetchTicketOptions = {
  readonly config: () => StrictConfig<AzureDevopsConfig>;
  readonly memory: TypesMemory;
  readonly now: () => number;
  readonly fetch?: AdoFetch | undefined;
  /** Whether the connector was removed since this fetch started. */
  readonly removed: () => boolean;
};

export async function azureDevopsConfiguredOrg(vault: NimbusVault): Promise<string | null> {
  return await readConnectorSecret(vault, SERVICE_ID, "org");
}

/** Whether a fetch of `url` would ask Azure DevOps: a ticket's address in the signed-in organization. */
export function azureDevopsFetchOneUrlIsSupported(url: string, org: string | null): boolean {
  return ticketAddress(url, org) !== null;
}

function missed(reason: FetchMissReason): FetchOneResult {
  return { status: "not_found", reason };
}

function missFor(err: unknown): FetchOneResult {
  if (err instanceof RateLimitError) return { status: "rate_limited" };
  if (err instanceof UnauthenticatedError || err instanceof AdoNotAllowed) {
    return missed("unauthorized");
  }
  if (isHttpFailure(err, WHAT, 404)) return missed("absent");
  const timedOut = err instanceof Error && err.name === "TimeoutError";
  return missed(timedOut || isUnreachable(err, WHAT) ? "unreachable" : "upstream_error");
}

function mayRead(setting: StrictConfig<AzureDevopsConfig>, project: string): boolean {
  if (setting.kind === "error") return false;
  const { projects } = setting.config;
  return projects === null || projects.some((name) => name.toLowerCase() === project.toLowerCase());
}

/** The project's own id and spelling: the address may write it in another case. */
async function projectNamed(ask: AdoAsk, name: string): Promise<AdoProject | null> {
  const { data } = await ask(WHAT, { path: ["_apis", "projects", name] });
  const id = stringField(data, "id") ?? "";
  const written = stringField(data, "name") ?? "";
  return id === "" || written === "" ? null : { id, name: written };
}

export async function fetchTicket(
  ctx: SyncContext,
  url: string,
  options: FetchTicketOptions,
): Promise<FetchOneResult> {
  const [org, token, userId] = await Promise.all([
    ctx.getSecret("org"),
    ctx.getSecret("token"),
    ctx.getSecret("user_id"),
  ]);
  if (!org || !token || !userId) return missed("no_credential");
  const wanted = ticketAddress(url, org);
  if (wanted === null) return { status: "unsupported_url" };
  if (!mayRead(options.config(), wanted.project)) return missed("absent");

  const { now, fetch, memory } = options;
  const signal = AbortSignal.timeout(FETCH_ONE_TIMEOUT_MS);
  const ask: AdoAsk = (what, req) => adoRequest({ org, token }, req, { what, now, fetch, signal });
  try {
    const project = await projectNamed(ask, wanted.project);
    if (project === null) return missed("absent");
    const types = await typesOf(ask, { org, projectId: project.id, now: now(), memory });
    const { data } = await ask(WHAT, {
      path: [project.id, "_apis", "wit", "workitemsbatch"],
      body: { ids: [wanted.id], $expand: "fields", errorPolicy: "omit" },
    });
    // Removal has deleted, or is about to delete, everything of Azure DevOps: write nothing after it.
    if (options.removed()) return missed("no_credential");
    const [ticket] = extractRecords(data, "value");
    if (ticket === undefined || isElsewhere(ticket, project)) return missed("absent");
    const id = upsertTicket(ctx, ticket, { org, project, types, now: now() });
    return id === null
      ? missed("absent")
      : { status: "indexed", itemId: itemPrimaryKey(SERVICE_ID, id) };
  } catch (err) {
    return missFor(err);
  }
}
