// How Linear issue nodes become indexed rows.

import type { SyncContext } from "../../sync/types.ts";
import { type WorkItemMeta, workItemMetadata } from "../../trackers/work-item.ts";
import { msFromIso, normalizeLinearStateType } from "../ticket-depth.ts";
import { resolveTicketPerson, type TicketUserShape, ticketAssigneeIds } from "../ticket-people.ts";
import { asRecord, stringField } from "../unknown-record.ts";

// Declared here too: the index-lane census resolves a service name within one file only.
const SERVICE_ID = "linear";

function maxIso(a: string, b: string): string {
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

const LINEAR_USER: TicketUserShape = {
  account: "linearMemberId",
  id: "id",
  email: "email",
  name: "name",
};

/**
 * What a Linear issue node says, for the shared ticket keys (`trackers/work-item.ts`).
 * `project_id` is Linear-only: Linear has no Epic issue type, so a project is its
 * epic-shaped grouping. `parent_key` is independent of it and both may be present.
 */
function linearDepthMetadata(ctx: SyncContext, row: Record<string, unknown>): WorkItemMeta {
  const state = asRecord(row["state"]);
  const stateType = state === undefined ? undefined : stringField(state, "type");
  const parent = asRecord(row["parent"]);
  const project = asRecord(row["project"]);
  return workItemMetadata({
    status: state === undefined ? undefined : stringField(state, "name"),
    statusCategoryRaw: stateType,
    statusCategory: normalizeLinearStateType(stateType),
    createdAtMs: msFromIso(stringField(row, "createdAt")),
    // A canceled issue is resolved too — it left the board. `completedAt` wins
    // when both are set; `status_category` carries which outcome it was.
    resolvedAtMs:
      msFromIso(stringField(row, "completedAt")) ?? msFromIso(stringField(row, "canceledAt")),
    dueAtMs: msFromIso(stringField(row, "dueDate")),
    parentKey: parent === undefined ? undefined : stringField(parent, "identifier"),
    projectId: project === undefined ? undefined : stringField(project, "id"),
    assigneeIds: ticketAssigneeIds(ctx, row["assignee"], LINEAR_USER),
  });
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
  const authorId = resolveTicketPerson(ctx, asRecord(row["creator"]), LINEAR_USER);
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
    metadata: { linearId: id, identifier, ...linearDepthMetadata(ctx, row) },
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
