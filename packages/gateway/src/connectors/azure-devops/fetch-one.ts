/**
 * Opening one ticket or pull request by its address, `https://dev.azure.com/<organization>/<project>` followed by
 * `/_workitems/edit/<id>` or `/_git/<repository>/pullrequest/<id>`. Only the signed-in organization's, only a
 * project the owner lets Nimbus read, and the row is written as the sync writes it.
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
import { type PullRequestAddress, pullRequestAddress, ticketAddress } from "./org.ts";
import { listedPr, upsertPullRequest } from "./pull-request-row.ts";
import {
  type AdoAsk,
  type AdoFetch,
  AdoNotAllowed,
  adoRequest,
  isHttpFailure,
  isUnreachable,
} from "./request.ts";
import { storeReviews } from "./reviews.ts";
import { type TypesMemory, typesOf } from "./run.ts";

const SERVICE_ID = "azure_devops";
const WHAT = "Azure DevOps ticket or pull request";

export type FetchOneOptions = {
  readonly config: () => StrictConfig<AzureDevopsConfig>;
  readonly memory: TypesMemory;
  readonly now: () => number;
  readonly fetch?: AdoFetch | undefined;
  /** Whether the connector was removed since this fetch started: nothing may be written after that. */
  readonly removed: () => boolean;
};

export async function azureDevopsConfiguredOrg(vault: NimbusVault): Promise<string | null> {
  return await readConnectorSecret(vault, SERVICE_ID, "org");
}

/** Whether a fetch of `url` would ask Azure DevOps: an address of the signed-in organization. */
export function azureDevopsFetchOneUrlIsSupported(url: string, org: string | null): boolean {
  return ticketAddress(url, org) !== null || pullRequestAddress(url, org) !== null;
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

type Reading = {
  readonly ctx: SyncContext;
  readonly org: string;
  readonly ask: AdoAsk;
  readonly options: FetchOneOptions;
};

async function readTicket(
  { ctx, org, ask, options }: Reading,
  wanted: { readonly project: string; readonly id: number },
): Promise<FetchOneResult> {
  const { now, memory } = options;
  const project = await projectNamed(ask, wanted.project);
  if (project === null) return missed("absent");
  const types = await typesOf(ask, { org, projectId: project.id, now: now(), memory });
  const { data } = await ask(WHAT, {
    path: [project.id, "_apis", "wit", "workitemsbatch"],
    body: { ids: [wanted.id], $expand: "all", errorPolicy: "omit" },
  });
  if (options.removed()) return missed("no_credential");
  const [ticket] = extractRecords(data, "value");
  if (ticket === undefined || isElsewhere(ticket, project)) return missed("absent");
  const id = upsertTicket(ctx, ticket, { org, project, types, now: now() });
  return id === null
    ? missed("absent")
    : { status: "indexed", itemId: itemPrimaryKey(SERVICE_ID, id) };
}

async function readPullRequest(
  { ctx, org, ask, options }: Reading,
  wanted: PullRequestAddress,
): Promise<FetchOneResult> {
  const { data } = await ask(WHAT, {
    path: [
      ...[wanted.project, "_apis", "git", "repositories", wanted.repo],
      ...["pullrequests", String(wanted.id)],
    ],
    query: { includeWorkItemRefs: "true" },
  });
  if (options.removed()) return missed("no_credential");
  const at = { org, now: options.now() };
  const read = listedPr(data, at);
  // An old name still leads to a project, so what counts is the name in the answer.
  if (read?.id !== wanted.id || !mayRead(options.config(), read.project)) return missed("absent");
  upsertPullRequest(ctx, data, read, at);
  storeReviews(ctx, data, read, at.now);
  return { status: "indexed", itemId: itemPrimaryKey(SERVICE_ID, read.externalId) };
}

export async function fetchOne(
  ctx: SyncContext,
  url: string,
  options: FetchOneOptions,
): Promise<FetchOneResult> {
  const [org, token, userId] = await Promise.all([
    ctx.getSecret("org"),
    ctx.getSecret("token"),
    ctx.getSecret("user_id"),
  ]);
  if (!org || !token || !userId) return missed("no_credential");
  const ticket = ticketAddress(url, org);
  const pullRequest = pullRequestAddress(url, org);
  const wanted = ticket ?? pullRequest;
  if (wanted === null) return { status: "unsupported_url" };
  if (!mayRead(options.config(), wanted.project)) return missed("absent");

  const { now, fetch } = options;
  const signal = AbortSignal.timeout(FETCH_ONE_TIMEOUT_MS);
  const ask: AdoAsk = (what, req) => adoRequest({ org, token }, req, { what, now, fetch, signal });
  const reading: Reading = { ctx, org, ask, options };
  try {
    return pullRequest === null
      ? await readTicket(reading, wanted)
      : await readPullRequest(reading, pullRequest);
  } catch (err) {
    return missFor(err);
  }
}
