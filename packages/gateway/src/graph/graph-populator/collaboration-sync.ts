/** Graph edges for collaboration items: pull requests, reviews, issues, commits, CI runs and messages. */

import type { Database } from "bun:sqlite";
import { BODY_PREVIEW_MAX } from "../../index/body-caps.ts";
import { relinkDeploymentsForCiRun, relinkDeploymentsForCommit } from "../deployment-edges.ts";
import { extractCommitShas, extractIssueRefs, extractMondayItemRefs } from "../graph-refs.ts";
import {
  ensureGraphEntity,
  upsertGraphEntity,
  upsertGraphEntityNamespaced,
  upsertGraphRelation,
} from "../relationship-graph.ts";
import {
  personDisplayName,
  repoPathFromMetadata,
  stringField,
  upsertAuthorEntityFor,
  upsertRepoEntityFor,
  upsertWorkspaceEntityFor,
} from "./entities.ts";
import {
  findAzureTicketEntityIds,
  findCommitEntityIds,
  findIssueEntityIds,
  findMondayItemEntityIds,
} from "./ref-lookup.ts";
import { clearOutgoingRelationsOfType, clearRelationsTouchingEntity } from "./relations.ts";
import type { IndexedItemGraphInput } from "./types.ts";

/** The numbers of the tickets Azure DevOps itself joined with a pull request; other code hosts name none. */
function joinedAzureTickets(row: IndexedItemGraphInput): number[] {
  // lane-census: scope=pr service=azure_devops
  const numbers = row.metadata["work_items"];
  if (row.service !== "azure_devops" || !Array.isArray(numbers)) return [];
  return numbers.filter((n): n is number => typeof n === "number");
}

export function syncPrGraph(db: Database, row: IndexedItemGraphInput, now: number): void {
  const repoFull = repoPathFromMetadata(row.metadata);
  const prEntityId = upsertGraphEntity(db, {
    type: "pr",
    externalId: row.id,
    label: row.title,
    service: row.service,
    metadata: { repo: repoFull },
  });
  clearRelationsTouchingEntity(db, prEntityId);

  const repo = upsertRepoEntityFor(db, row);
  if (repo !== undefined) upsertGraphRelation(db, prEntityId, repo.entityId, "targets", now);

  const author = upsertAuthorEntityFor(db, row);
  if (author !== undefined) upsertGraphRelation(db, author.entityId, prEntityId, "authored", now);

  // lane-census: scope=pr
  const merged = row.metadata["merged"] === true;
  const mergeSha = stringField(row.metadata, "merge_commit_sha");
  if (merged && mergeSha !== undefined && mergeSha.length > 0) {
    const commitEntityId = upsertGraphEntity(db, {
      type: "commit",
      externalId: `${row.service}:${mergeSha}`,
      label: mergeSha.slice(0, 12),
      service: row.service,
      metadata: { sha: mergeSha },
    });
    upsertGraphRelation(db, prEntityId, commitEntityId, "merged_as", now);
    // A deployment that shipped this commit may have synced first: re-link it (IC2).
    relinkDeploymentsForCommit(db, mergeSha, now);
  }

  clearOutgoingRelationsOfType(db, prEntityId, "resolves");
  const text = `${row.title}\n${row.bodyPreview ?? ""}`;
  // One short of the cap: a preview never ends inside a surrogate pair.
  const cut = (row.bodyPreview?.length ?? 0) >= BODY_PREVIEW_MAX - 1;
  for (const issueId of [
    ...findIssueEntityIds(db, row.service, repoFull, extractIssueRefs(text)),
    ...findMondayItemEntityIds(db, extractMondayItemRefs(text, cut)),
    ...findAzureTicketEntityIds(db, joinedAzureTickets(row)),
  ]) {
    upsertGraphRelation(db, prEntityId, issueId, "resolves", now);
  }
}

/**
 * A `review` item is one reviewer acting on one PR, so it maps to exactly one
 * `person --reviewed--> pr` edge. Nothing is cleared here: the edge is
 * idempotent under `upsertGraphRelation`'s `ON CONFLICT (from_id, to_id, type)`,
 * and it is listed in CROSS_ITEM_RELATION_TYPES precisely so that no entity's
 * re-population retires it. The consequence — a review deleted upstream leaves
 * a stale edge — is disclosed rather than mechanised (spec 5.F).
 *
 * `ensureGraphEntity` (not `upsertGraphEntity`) for the PR side: a review can be
 * populated before its PR during a `regraph` replay, and clobbering the PR's
 * label with a synthesised one would corrupt every reader that displays it.
 */
export function syncReviewGraph(db: Database, row: IndexedItemGraphInput, now: number): void {
  if (row.authorId === null || row.authorId === "") {
    return;
  }
  const repoFull = stringField(row.metadata, "repo");
  // lane-census: scope=review
  const prNumber = row.metadata["pr_number"];
  // `stringField` already returns `undefined` for an empty/whitespace-only value — an
  // `=== ""` disjunct here would be dead code (M-3).
  if (repoFull === undefined || typeof prNumber !== "number") {
    return;
  }

  const prItemId = `${row.service}:${repoFull}#${String(prNumber)}`;
  const prEntityId = ensureGraphEntity(db, {
    type: "pr",
    externalId: prItemId,
    label: `${repoFull}#${String(prNumber)}`,
    service: row.service,
  });

  const label = personDisplayName(db, row.authorId) ?? row.authorId;
  const personEntityId = upsertGraphEntityNamespaced(db, {
    type: "person",
    externalId: row.authorId,
    label,
    service: row.service,
    writer: "symbols",
    metadata: {},
  });
  upsertGraphRelation(db, personEntityId, prEntityId, "reviewed", now);
}

export function syncIssueGraph(db: Database, row: IndexedItemGraphInput, now: number): void {
  const repoFull = repoPathFromMetadata(row.metadata);
  const issueEntityId = upsertGraphEntity(db, {
    type: "issue",
    externalId: row.id,
    label: row.title,
    service: row.service,
    metadata: { repo: repoFull },
  });
  clearRelationsTouchingEntity(db, issueEntityId);

  const repo = upsertRepoEntityFor(db, row);
  if (repo !== undefined) upsertGraphRelation(db, issueEntityId, repo.entityId, "belongs_to", now);

  const author = upsertAuthorEntityFor(db, row);
  if (author !== undefined) upsertGraphRelation(db, author.entityId, issueEntityId, "opened", now);
}

export function syncGitCommitGraph(db: Database, row: IndexedItemGraphInput, now: number): void {
  const repoRoot = stringField(row.metadata, "repoRoot");
  const sha = stringField(row.metadata, "sha");
  if (sha === undefined) {
    return;
  }
  const commitEntityId = upsertGraphEntity(db, {
    type: "commit",
    externalId: `${row.service}:${sha}`,
    label: row.title,
    service: row.service,
    metadata: { sha, repoRoot: repoRoot ?? null },
  });
  clearRelationsTouchingEntity(db, commitEntityId);
  const wsId = upsertWorkspaceEntityFor(db, repoRoot);
  if (wsId !== undefined) upsertGraphRelation(db, commitEntityId, wsId, "in_repo", now);
  // The clear above dropped any incoming `deployed` edge: re-emit it (IC2).
  relinkDeploymentsForCommit(db, sha, now);
}

/**
 * A CI run is an entity so a deployment can point at what built it (`built_by`, IC2). The run's own sync
 * clears the edges that touch it and re-links the deployments whose sha is a prefix of its head sha. One
 * entity upsert and one indexed select per `ci_run` item written.
 */
export function syncCiRunGraph(db: Database, row: IndexedItemGraphInput, now: number): void {
  const runEntityId = upsertGraphEntity(db, {
    type: "ci_run",
    externalId: row.id,
    label: row.title,
    service: row.service,
    metadata: {},
  });
  clearRelationsTouchingEntity(db, runEntityId);
  // lane-census: scope=ci_run service=circleci,github_actions,gitlab
  relinkDeploymentsForCiRun(db, row.metadata["head_sha"], now);
}

export function syncMessageGraph(db: Database, row: IndexedItemGraphInput, now: number): void {
  const msgEntityId = upsertGraphEntity(db, {
    type: "message",
    externalId: row.id,
    label: row.title,
    service: row.service,
    metadata: {},
  });
  clearRelationsTouchingEntity(db, msgEntityId);

  const author = upsertAuthorEntityFor(db, row);
  if (author !== undefined) upsertGraphRelation(db, author.entityId, msgEntityId, "posted", now);

  const channel = stringField(row.metadata, "channel");
  if (channel !== undefined) {
    const chExt = `${row.service}:${channel}`;
    const chId = upsertGraphEntity(db, {
      type: "channel",
      externalId: chExt,
      label: channel,
      service: row.service,
    });
    upsertGraphRelation(db, msgEntityId, chId, "belongs_to", now);
  }

  clearOutgoingRelationsOfType(db, msgEntityId, "mentions");
  const text = `${row.title}\n${row.bodyPreview ?? ""}`;
  const mentioned = new Set<string>([
    ...findIssueEntityIds(db, row.service, undefined, extractIssueRefs(text)),
    ...findCommitEntityIds(db, extractCommitShas(text)),
  ]);
  for (const targetId of mentioned) {
    upsertGraphRelation(db, msgEntityId, targetId, "mentions", now);
  }
}
