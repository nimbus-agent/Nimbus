// How Linear issue nodes become indexed rows.

import type { PersonSyncHints } from "../../people/person-types.ts";
import type { SyncContext } from "../../sync/types.ts";
import { msFromIso, normalizeLinearStateType, TICKET_META_VERSION } from "../ticket-depth.ts";
import { asRecord, stringField } from "../unknown-record.ts";

// Declared here too: the index-lane census resolves a service name within one file only.
const SERVICE_ID = "linear";

function maxIso(a: string, b: string): string {
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

function resolveLinearIssueAuthorId(
  ctx: SyncContext,
  creatorEmail: string | undefined,
  creatorId: string | undefined,
  creatorName: string | undefined,
): string | null {
  if (creatorEmail !== undefined && creatorEmail !== "") {
    const hints: PersonSyncHints = {
      canonicalEmail: creatorEmail,
      displayName: creatorName ?? creatorEmail,
    };
    if (creatorId !== undefined) {
      hints.linearMemberId = creatorId;
    }
    return ctx.resolvePerson(hints);
  }
  if (creatorId !== undefined && creatorId !== "") {
    return ctx.resolvePerson({
      linearMemberId: creatorId,
      displayName: creatorName ?? creatorId,
    });
  }
  return null;
}

/**
 * Same key names as `jiraDepthMetadata` in `jira-sync/issue-row.ts` — the contract is
 * shared so no consumer branches on service. `project_id` is Linear-only:
 * Linear has no Epic issue type, so a project is its epic-shaped grouping.
 * `parent_key` is independent of it and both may be present.
 */
function linearDepthMetadata(row: Record<string, unknown>): Record<string, unknown> {
  const meta: Record<string, unknown> = { meta_v: TICKET_META_VERSION };

  const state = asRecord(row["state"]);
  const stateName = state === undefined ? undefined : stringField(state, "name");
  if (stateName !== undefined && stateName !== "") {
    meta["status"] = stateName;
  }
  const stateType = state === undefined ? undefined : stringField(state, "type");
  if (stateType !== undefined && stateType !== "") {
    meta["status_category_raw"] = stateType;
  }
  meta["status_category"] = normalizeLinearStateType(stateType);

  const created = msFromIso(stringField(row, "createdAt"));
  if (created !== undefined) {
    meta["created_at_ms"] = created;
  }
  // A canceled issue is resolved too — it left the board. `completedAt` wins
  // when both are set; `status_category` carries which outcome it was.
  const resolved =
    msFromIso(stringField(row, "completedAt")) ?? msFromIso(stringField(row, "canceledAt"));
  if (resolved !== undefined) {
    meta["resolved_at_ms"] = resolved;
  }
  const due = msFromIso(stringField(row, "dueDate"));
  if (due !== undefined) {
    meta["due_at_ms"] = due;
  }

  const parent = asRecord(row["parent"]);
  const parentKey = parent === undefined ? undefined : stringField(parent, "identifier");
  if (parentKey !== undefined && parentKey !== "") {
    meta["parent_key"] = parentKey;
  }

  const project = asRecord(row["project"]);
  const projectId = project === undefined ? undefined : stringField(project, "id");
  if (projectId !== undefined && projectId !== "") {
    meta["project_id"] = projectId;
  }

  return meta;
}

function linearUpsertSingleIssue(
  ctx: SyncContext,
  row: Record<string, unknown>,
  syncTime: number,
  maxUpdatedIn: string,
): { count: number; maxUpdated: string } {
  const id = stringField(row, "id");
  const identifier = stringField(row, "identifier");
  if (id === undefined || identifier === undefined) {
    return { count: 0, maxUpdated: maxUpdatedIn };
  }
  const title = stringField(row, "title") ?? identifier;
  const desc = stringField(row, "description");
  const updatedAt = stringField(row, "updatedAt");
  const url = stringField(row, "url");
  const modified = updatedAt === undefined || updatedAt === "" ? syncTime : Date.parse(updatedAt);
  let maxUpdated = maxUpdatedIn;
  if (updatedAt !== undefined && updatedAt !== "") {
    maxUpdated = maxIso(maxUpdated, updatedAt);
  }
  const creator = asRecord(row["creator"]);
  const creatorId = creator === undefined ? undefined : stringField(creator, "id");
  const creatorEmail = creator === undefined ? undefined : stringField(creator, "email");
  const creatorName = creator === undefined ? undefined : stringField(creator, "name");
  const authorId = resolveLinearIssueAuthorId(ctx, creatorEmail, creatorId, creatorName);
  ctx.upsertItem({
    service: SERVICE_ID,
    type: "issue",
    externalId: identifier,
    title: title.length > 512 ? title.slice(0, 512) : title,
    body: desc ?? "",
    url: url ?? null,
    canonicalUrl: url ?? null,
    modifiedAt: Number.isFinite(modified) ? modified : syncTime,
    authorId,
    metadata: { linearId: id, identifier, ...linearDepthMetadata(row) },
    pinned: false,
    syncedAt: syncTime,
  });
  return { count: 1, maxUpdated };
}

export function linearUpsertIssueNodes(
  ctx: SyncContext,
  nodes: ReadonlyArray<Record<string, unknown>>,
  maxUpdatedIn: string,
): { count: number; maxUpdated: string } {
  let count = 0;
  let maxUpdated = maxUpdatedIn;
  const syncTime = Date.now();
  for (const node of nodes) {
    const row = asRecord(node);
    if (row === undefined) {
      continue;
    }
    const r = linearUpsertSingleIssue(ctx, row, syncTime, maxUpdated);
    count += r.count;
    maxUpdated = r.maxUpdated;
  }
  return { count, maxUpdated };
}
