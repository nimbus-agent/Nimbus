/** How one build of Azure Pipelines becomes an indexed row, and whether a list entry says anything new about it. */

import type { SyncContext } from "../../sync/types.ts";
import { azureRepoName } from "../../util/azure-repo-name.ts";
import { parseJsonObject } from "../../util/json-object.ts";
import { buildCiRunMetadata, normalizeAzureBuild } from "../ci-run-meta.ts";
import { canonicalEpochMs } from "../pr-meta.ts";
import { asRecord, numberField, stringField } from "../unknown-record.ts";
import { markOf, numbersMarked, projectMark } from "./mark.ts";
import { azureCodeIn, buildUrl, githubRepoIn } from "./org.ts";
import { personOf } from "./person.ts";

// Declared here: the index-lane census resolves a service name within one file only.
const SERVICE_ID = "azure_devops";
const MAX_TITLE = 512;
const MAX_TAGS = 20;
const MAX_TAG = 100;
const GUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

type Raw = Record<string, unknown>;

export type KnownProject = { readonly id: string; readonly name: string };

export type BuildPlace = {
  readonly org: string;
  readonly project: KnownProject;
  /** Every project Nimbus reads: an address may name one by its id. */
  readonly projects: readonly KnownProject[];
};

export type ListedBuild = {
  readonly id: number;
  readonly externalId: string;
  readonly isRunning: boolean;
  /** By Azure's clock. */
  readonly finishedMs: number | null;
  readonly title: string;
  readonly url: string;
  readonly modifiedAt: number | null;
  /** Everything that is stored of it, to know the same entry again. */
  readonly seen: string;
  readonly meta: Raw;
  readonly requestedFor: unknown;
};

/** A build's number is only its own within one organization's project list; the project's id keeps them apart. */
export const buildExternalId = (projectId: string, id: number): string =>
  `${projectId}/build-${String(id)}`;

const timeOf = (raw: Raw, key: string): number | undefined => canonicalEpochMs(raw[key]);

/** The project an address names by its id, or the name it was written with. */
function projectName(written: string, at: BuildPlace): string | undefined {
  if (!GUID.test(written)) return written;
  return at.projects.find(({ id }) => id.toLowerCase() === written.toLowerCase())?.name;
}

function azureRepoOf(repository: Raw, at: BuildPlace): string | undefined {
  const url = stringField(repository, "url") ?? "";
  const name = stringField(repository, "name") ?? "";
  const written = url === "" ? { project: at.project.name, repo: name } : azureCodeIn(url, at.org);
  if (written === null) return undefined;
  const project = projectName(written.project, at);
  const repo = GUID.test(written.repo) ? name : written.repo;
  return project === undefined || repo === "" ? undefined : azureRepoName(at.org, project, repo);
}

/** The id of another project that a build's code lies in, when its address names it so. */
export function foreignProjectId(raw: Raw, org: string, ownId: string): string | null {
  const repository = asRecord(raw["repository"]) ?? {};
  if (stringField(repository, "type") !== "TfsGit") return null;
  const { project = "" } = azureCodeIn(stringField(repository, "url") ?? "", org) ?? {};
  return GUID.test(project) && project.toLowerCase() !== ownId.toLowerCase() ? project : null;
}

/** The code a build is of. For any other host Azure's `id` is no name that a setting could hold. */
function repoOf(raw: Raw, at: BuildPlace): string | undefined {
  const repository = asRecord(raw["repository"]) ?? {};
  const type = stringField(repository, "type");
  if (type === "TfsGit") return azureRepoOf(repository, at);
  if (type !== "GitHub") return undefined;
  return githubRepoIn(stringField(repository, "url") ?? "") ?? undefined;
}

type Code = { readonly branch?: string | undefined; readonly headSha?: string | undefined };

/**
 * A pull request is built from a merge made up for it. Its own branch and commit stand in the trigger for code on
 * GitHub, and in the parameters for Azure Repos. Those may hold a team's own values: only these two are read.
 */
function pullRequestSource(raw: Raw, trigger: Raw): Code {
  const parameters = parseJsonObject(stringField(raw, "parameters") ?? null) ?? {};
  const branch =
    stringField(trigger, "pr.sourceBranch") ??
    stringField(parameters, "system.pullRequest.sourceBranch");
  const headSha =
    stringField(trigger, "pr.sourceSha") ??
    stringField(parameters, "system.pullRequest.sourceCommitId");
  return { branch: branch?.replace(/^refs\/heads\//, ""), headSha };
}

function codeOf(raw: Raw, trigger: Raw): Code {
  if (stringField(raw, "reason") !== "pullRequest") {
    const branch = /^refs\/(?:heads|tags)\/(.+)$/.exec(stringField(raw, "sourceBranch") ?? "")?.[1];
    return { branch, headSha: stringField(raw, "sourceVersion") };
  }
  const isFork = stringField(trigger, "pr.isFork")?.toLowerCase() === "true";
  const { branch, headSha } = pullRequestSource(raw, trigger);
  // The fork's `main` is not ours.
  return { branch: isFork ? undefined : branch, headSha };
}

const tagsOf = (raw: Raw): string[] => {
  const tags: unknown[] = Array.isArray(raw["tags"]) ? raw["tags"] : [];
  return tags
    .filter((tag): tag is string => typeof tag === "string" && tag.length <= MAX_TAG)
    .slice(0, MAX_TAGS);
};

const pullRequestNumber = (trigger: Raw): number | undefined => {
  const text = stringField(trigger, "pr.number") ?? "";
  return /^[1-9]\d{0,9}$/.test(text) ? Number(text) : undefined;
};

const present = (record: Raw): Raw =>
  Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));

/** `Pay Team/Release/Shop/Deploy shop`: two pipelines may have one name, in two folders or two projects. */
function workflowName(definition: Raw, pipeline: string, at: BuildPlace): string {
  const folders = (stringField(definition, "path") ?? "").split("\\").filter((part) => part !== "");
  return [at.project.name, ...folders, pipeline].join("/");
}

/** What one entry says, from a list or alone; null for what is no build. Only the keys named here are kept. */
export function listedBuild(raw: Raw, at: BuildPlace): ListedBuild | null {
  const id = numberField(raw, "id") ?? 0;
  const definition = asRecord(raw["definition"]) ?? {};
  const pipeline = stringField(definition, "name") ?? "";
  if (!Number.isSafeInteger(id) || id < 1 || pipeline === "" || raw["deleted"] === true)
    return null;
  const status = stringField(raw, "status");
  const result = stringField(raw, "result");
  const conclusion = normalizeAzureBuild(status, result);
  const isRunning = conclusion === "running";
  const trigger = asRecord(raw["triggerInfo"]) ?? {};
  const number = stringField(raw, "buildNumber");
  const queued = timeOf(raw, "queueTime");
  const started = timeOf(raw, "startTime");
  const finished = timeOf(raw, "finishTime");
  const pipelineId = numberField(definition, "id");
  const title = `${pipeline} #${number ?? String(id)}`.slice(0, MAX_TITLE);
  const url = buildUrl(at.org, at.project.name, id);
  const meta = buildCiRunMetadata(
    present({
      build_number: number,
      build_status: status,
      reason: stringField(raw, "reason"),
      pr_number: pullRequestNumber(trigger),
      tags: tagsOf(raw),
      queued_at_ms: queued,
      started_at_ms: started,
      finished_at_ms: finished,
      ado_project_id: at.project.id,
      ado_project: at.project.name,
      // It stays when the pipeline is renamed or moved to another folder.
      ado_pipeline: pipelineId === undefined ? undefined : projectMark(at.project.id, pipelineId),
      // Only while it is unfinished: the sync finds the unfinished ones by it.
      ado_running: isRunning ? projectMark(at.project.id, id) : undefined,
    }),
    {
      conclusion,
      conclusionRaw: isRunning ? status : (result ?? status),
      repo: repoOf(raw, at),
      workflowName: workflowName(definition, pipeline, at),
      ...codeOf(raw, trigger),
    },
  );
  return {
    id,
    externalId: buildExternalId(at.project.id, id),
    isRunning,
    finishedMs: finished ?? null,
    title,
    url,
    // When it was asked for, as GitHub's runs are filed: a late finish does not move it.
    modifiedAt: queued ?? started ?? finished ?? null,
    seen: markOf([title, url, meta]),
    meta,
    requestedFor: raw["requestedFor"],
  };
}

/** The numbers of the project's builds that the index holds as unfinished. */
export const unfinishedNumbers = (
  ctx: Pick<SyncContext, "listIndexedMetadataValues">,
  projectId: string,
): number[] => numbersMarked(ctx, "ado_running", projectId);

/** True when the entry says nothing that is not stored. */
export function isSameBuild(listed: ListedBuild, stored: string | null): boolean {
  return parseJsonObject(stored)?.["ado_seen"] === listed.seen;
}

/** The person who asked for it; the accounts that builds run under have no address. */
function authorOf(ctx: Pick<SyncContext, "resolvePerson">, raw: unknown): string | null {
  const account = stringField(asRecord(raw) ?? {}, "uniqueName") ?? "";
  return account.includes("@") ? personOf(ctx, raw) : null;
}

export function upsertBuild(
  ctx: Pick<SyncContext, "resolvePerson" | "upsertItem">,
  listed: ListedBuild,
  now: number,
): void {
  // Named in the call below for the index-lane census, which looks no further than that.
  const { reason, ado_pipeline } = listed.meta;
  ctx.upsertItem({
    service: SERVICE_ID,
    type: "ci_run",
    externalId: listed.externalId,
    title: listed.title,
    bodyPreview: "",
    url: listed.url,
    canonicalUrl: listed.url,
    modifiedAt: listed.modifiedAt ?? now,
    authorId: authorOf(ctx, listed.requestedFor),
    metadata: { ...listed.meta, reason, ado_pipeline, ado_seen: listed.seen },
    pinned: false,
    syncedAt: now,
  });
}
