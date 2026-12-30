/** How one pull request of Azure Repos becomes an indexed row, and whether a list entry says anything new about it. */

import { createHash } from "node:crypto";
import { itemPrimaryKey } from "../../index/item-key.ts";
import type { SyncContext } from "../../sync/types.ts";
import { azureRepoName } from "../../util/azure-repo-name.ts";
import { parseJsonObject } from "../../util/json-object.ts";
import {
  buildPrMetadata,
  canonicalEpochMs,
  normalizeAzurePrState,
  type PrState,
} from "../pr-meta.ts";
import { asRecord, extractRecords, numberField, stringField } from "../unknown-record.ts";
import { pullRequestUrl } from "./org.ts";
import { personOf } from "./person.ts";

// Declared here: the index-lane census resolves a service name within one file only.
const SERVICE_ID = "azure_devops";
const MAX_TITLE = 512;
/** A list gives this much of the text; only the answer to a single question has all of it. */
const LISTED_TEXT = 400;

type Raw = Record<string, unknown>;

export type PrPlace = { readonly org: string; readonly now: number };

/** `known` is false while Azure DevOps works it out; the last answer stands until then. */
type MergeAnswer = { readonly known: boolean; readonly state?: string };

export type ListedPr = {
  readonly id: number;
  readonly externalId: string;
  readonly projectId: string;
  readonly project: string;
  readonly repositoryId: string;
  readonly url: string;
  readonly isOpen: boolean;
  readonly merge: MergeAnswer;
  /** Title and text as a list gives them, to see a change of them. */
  readonly text: string;
  /** Everything else a list gives, to know the same entry again. */
  readonly seen: string;
  readonly meta: Raw;
};

export const pullRequestExternalId = (id: number): string => `pr-${String(id)}`;

const markOf = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

const branchName = (raw: Raw, key: string): string | undefined =>
  stringField(raw, key)?.replace(/^refs\/heads\//, "");

const commitId = (raw: Raw, key: string): string | undefined =>
  stringField(asRecord(raw[key]) ?? {}, "commitId");

const labelsOf = (raw: Raw): string[] =>
  extractRecords(raw, "labels").flatMap((label) =>
    label["active"] === false ? [] : (stringField(label, "name") ?? []),
  );

/** A closed pull request is not merged any more, so its merge state says nothing. */
function mergeOf(raw: Raw, state: PrState | undefined): MergeAnswer {
  const status = stringField(raw, "mergeStatus");
  if (state === "merged" || state === "closed") return { known: true };
  if (status === undefined || status === "queued" || status === "notSet") return { known: false };
  if (status === "conflicts") return { known: true, state: "dirty" };
  return status === "succeeded" ? { known: true, state: "clean" } : { known: true };
}

type RepoOf = {
  readonly id: string;
  readonly name: string;
  readonly projectId: string;
  readonly project: string;
};

function repoOf(raw: Raw): RepoOf | null {
  const repository = asRecord(raw["repository"]) ?? {};
  const project = asRecord(repository["project"]) ?? {};
  const found = {
    id: stringField(repository, "id") ?? "",
    name: stringField(repository, "name") ?? "",
    projectId: stringField(project, "id") ?? "",
    project: stringField(project, "name") ?? "",
  };
  return Object.values(found).includes("") ? null : found;
}

const openMark = (projectId: string, id: number): string => `${projectId}/${String(id)}`;

/** The numbers of the project's pull requests that the index holds as open. */
export function openNumbers(
  ctx: Pick<SyncContext, "listIndexedMetadataValues">,
  projectId: string,
): number[] {
  const mine = openMark(projectId, 0).slice(0, -1);
  return ctx
    .listIndexedMetadataValues(SERVICE_ID, "ado_open")
    .filter((mark) => mark.startsWith(mine))
    .map((mark) => Number(mark.slice(mine.length)))
    .filter((id) => Number.isSafeInteger(id) && id > 0);
}

/** What one entry says, from a list or alone; null for what is no pull request. */
export function listedPr(raw: Raw, { org }: PrPlace): ListedPr | null {
  const id = numberField(raw, "pullRequestId") ?? 0;
  const repo = repoOf(raw);
  if (repo === null || !Number.isSafeInteger(id) || id < 1) return null;
  const status = stringField(raw, "status");
  const state = normalizeAzurePrState(status);
  const text = markOf([
    stringField(raw, "title") ?? "",
    (stringField(raw, "description") ?? "").slice(0, LISTED_TEXT),
  ]);
  const meta = buildPrMetadata(
    {
      ado_project_id: repo.projectId,
      // Only while it is open: the sync finds the open ones by it when its own list of them is lost.
      ado_open: state === "open" ? openMark(repo.projectId, id) : undefined,
      draft: raw["isDraft"] === true,
      labels: labelsOf(raw),
      head_sha: commitId(raw, "lastMergeSourceCommit"),
      merge_commit_sha: state === "merged" ? commitId(raw, "lastMergeCommit") : undefined,
      target_branch: branchName(raw, "targetRefName"),
      closed_at_ms: state === "open" ? undefined : canonicalEpochMs(stringField(raw, "closedDate")),
    },
    {
      state,
      stateRaw: status,
      openedAtMs: canonicalEpochMs(stringField(raw, "creationDate")),
      mergedAtMs: canonicalEpochMs(stringField(raw, "closedDate")),
      repo: azureRepoName(org, repo.project, repo.name),
      number: id,
      // The fork's `main` is not ours.
      branch: raw["forkSource"] === undefined ? branchName(raw, "sourceRefName") : undefined,
    },
  );
  return {
    id,
    externalId: pullRequestExternalId(id),
    projectId: repo.projectId,
    project: repo.project,
    repositoryId: repo.id,
    isOpen: state === "open",
    url: pullRequestUrl(org, repo.project, repo.name, id),
    merge: mergeOf(raw, state),
    text,
    seen: markOf([text, meta]),
    meta,
  };
}

/** True when a list entry says nothing that is not stored. Its votes are not asked about: they have their own rows. */
export function isUnchanged(listed: ListedPr, stored: string | null): boolean {
  const before = parseJsonObject(stored);
  return (
    before !== null &&
    before["ado_seen"] === listed.seen &&
    (!listed.merge.known || before["mergeable_state"] === listed.merge.state)
  );
}

const CHANGES = ["state", "draft", "head_sha", "ado_text"] as const;

/** Azure DevOps gives no time of change: a closed one has its own, an open one the time Nimbus saw it change. */
function changedAt(meta: Raw, before: Raw | null, now: number): number {
  const closed = numberField(meta, "closed_at_ms");
  if (closed !== undefined) return closed;
  if (before === null) return numberField(meta, "opened_at_ms") ?? now;
  if (CHANGES.some((key) => before[key] !== meta[key])) return now;
  return numberField(before, "changed_at_ms") ?? now;
}

/** The first entry that has an answer, else the stored one. */
function mergeState(entries: readonly ListedPr[], before: Raw | null): unknown {
  const known = entries.find((entry) => entry.merge.known);
  return known === undefined ? before?.["mergeable_state"] : known.merge.state;
}

const workItems = (detail: Raw): number[] =>
  extractRecords(detail, "workItemRefs")
    .map((ref) => Number(stringField(ref, "id") ?? ""))
    .filter((id) => Number.isSafeInteger(id) && id > 0);

/** Writes the whole row from the answer to a single question; `listed` is the entry that led to it. */
export function upsertPullRequest(
  ctx: Pick<SyncContext, "itemMetadata" | "resolvePerson" | "upsertItem">,
  detail: Raw,
  listed: ListedPr,
  at: PrPlace,
): void {
  const read = listedPr(detail, at);
  if (read?.id !== listed.id) return;
  const before = parseJsonObject(ctx.itemMetadata(itemPrimaryKey(SERVICE_ID, read.externalId)));
  // Both marks are as the list gave them, so that the same entry is known again.
  const meta: Raw = { ...read.meta, ado_text: listed.text, ado_seen: listed.seen };
  const modifiedAt = changedAt(meta, before, at.now);
  ctx.upsertItem({
    service: SERVICE_ID,
    type: "pr",
    externalId: read.externalId,
    title: (stringField(detail, "title") ?? "").slice(0, MAX_TITLE),
    body: stringField(detail, "description") ?? "",
    url: read.url,
    canonicalUrl: read.url,
    modifiedAt,
    authorId: personOf(ctx, detail["createdBy"]),
    metadata: {
      ...meta,
      mergeable_state: mergeState([read, listed], before),
      work_items: workItems(detail),
      changed_at_ms: modifiedAt,
    },
    pinned: false,
    syncedAt: at.now,
  });
}
