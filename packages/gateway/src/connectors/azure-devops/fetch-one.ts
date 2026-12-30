/**
 * Opening one ticket, pull request or build by its address, `https://dev.azure.com/<organization>/<project>` followed
 * by `/_workitems/edit/<id>`, `/_git/<repository>/pullrequest/<id>` or `/_build/results?buildId=<id>`. Only the signed-in organization's, only a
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
import { asRecord, extractRecords, stringField } from "../unknown-record.ts";
import { foreignProjectId, listedBuild, upsertBuild } from "./build-row.ts";
import { isElsewhere } from "./changes.ts";
import { type AdoProject, upsertTicket } from "./item-row.ts";
import { buildAddress, type PullRequestAddress, pullRequestAddress, ticketAddress } from "./org.ts";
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
import { readSignIn } from "./signed-in.ts";

const SERVICE_ID = "azure_devops";
const WHAT = "Azure DevOps ticket, pull request or build";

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
  return [ticketAddress, pullRequestAddress, buildAddress].some((read) => read(url, org) !== null);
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

type Reading = {
  readonly ctx: SyncContext;
  readonly org: string;
  readonly ask: AdoAsk;
  readonly options: FetchOneOptions;
};

/** One thing that is counted within its project. */
type Numbered = { readonly project: string; readonly id: number };

/**
 * The project's own id and spelling: the address may write it in another case. An old name still leads to a project,
 * so whether it may be read is decided by the name in the answer.
 */
async function projectNamed({ ask, options }: Reading, name: string): Promise<AdoProject | null> {
  const { data } = await ask(WHAT, { path: ["_apis", "projects", name] });
  const id = stringField(data, "id") ?? "";
  const written = stringField(data, "name") ?? "";
  if (id === "" || written === "" || !mayRead(options.config(), written)) return null;
  return { id, name: written };
}

async function readTicket(reading: Reading, wanted: Numbered): Promise<FetchOneResult> {
  const { ctx, org, ask, options } = reading;
  const { now, memory } = options;
  const project = await projectNamed(reading, wanted.project);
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
  const repository = [wanted.project, "_apis", "git", "repositories", wanted.repo];
  const { data } = await ask(WHAT, {
    path: [...repository, "pullrequests", String(wanted.id)],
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

/** The projects a build's row may name. The sync knows them all; here one more is asked for when its code lies there. */
async function projectsOf(
  reading: Reading,
  build: Record<string, unknown>,
  own: AdoProject,
): Promise<AdoProject[]> {
  const id = foreignProjectId(build, reading.org, own.id);
  if (id === null) return [own];
  const other = await projectNamed(reading, id).catch((err: unknown) => {
    // A project the token may not see is none of the sync's either.
    if (err instanceof AdoNotAllowed || isHttpFailure(err, WHAT, 404)) return null;
    throw err;
  });
  return other === null ? [own] : [own, other];
}

async function readBuild(reading: Reading, wanted: Numbered): Promise<FetchOneResult> {
  const { ctx, org, ask, options } = reading;
  const project = await projectNamed(reading, wanted.project);
  if (project === null) return missed("absent");
  const { data } = await ask(WHAT, {
    path: [project.id, "_apis", "build", "builds", String(wanted.id)],
  });
  const answered = stringField(asRecord(data["project"]) ?? {}, "id") ?? project.id;
  if (answered.toLowerCase() !== project.id.toLowerCase()) return missed("absent");
  const projects = await projectsOf(reading, data, project);
  if (options.removed()) return missed("no_credential");
  const read = listedBuild(data, { org, project, projects });
  if (read?.id !== wanted.id) return missed("absent");
  upsertBuild(ctx, read, options.now());
  return { status: "indexed", itemId: itemPrimaryKey(SERVICE_ID, read.externalId) };
}

/** What an address names, and how it is read; null for an address that is none of ours. */
function readerOf(url: string, org: string) {
  const ticket = ticketAddress(url, org);
  if (ticket !== null) {
    return { project: ticket.project, read: (reading: Reading) => readTicket(reading, ticket) };
  }
  const pull = pullRequestAddress(url, org);
  if (pull !== null) {
    return { project: pull.project, read: (reading: Reading) => readPullRequest(reading, pull) };
  }
  const build = buildAddress(url, org);
  if (build === null) return null;
  return { project: build.project, read: (reading: Reading) => readBuild(reading, build) };
}

export async function fetchOne(
  ctx: SyncContext,
  url: string,
  options: FetchOneOptions,
): Promise<FetchOneResult> {
  const signedIn = await readSignIn(ctx);
  if (signedIn === null) return missed("no_credential");
  const { org, token } = signedIn;
  const wanted = readerOf(url, org);
  if (wanted === null) return { status: "unsupported_url" };
  if (!mayRead(options.config(), wanted.project)) return missed("absent");

  const { now, fetch } = options;
  const signal = AbortSignal.timeout(FETCH_ONE_TIMEOUT_MS);
  const ask: AdoAsk = (what, req) => adoRequest({ org, token }, req, { what, now, fetch, signal });
  try {
    return await wanted.read({ ctx, org, ask, options });
  } catch (err) {
    return missFor(err);
  }
}
