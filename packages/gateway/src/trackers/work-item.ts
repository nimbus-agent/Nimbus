/**
 * The metadata keys every work tracker's ticket rows share, and the one writer of them. A consumer
 * reads the same key whatever the tracker, so no mapper spells a key itself.
 */

import { TICKET_META_VERSION, type TicketStatusCategory } from "../connectors/ticket-depth.ts";
import type { DueKind } from "./registry.ts";

/** What a mapper knows about one ticket. Leave out, or pass `undefined` for, what was not supplied. */
export type WorkItemFields = {
  /** Always known: `unknown` when the tracker's value is absent or unrecognised. */
  readonly statusCategory: TicketStatusCategory;
  readonly issueType?: string | undefined;
  readonly status?: string | undefined;
  readonly statusCategoryRaw?: string | undefined;
  readonly createdAtMs?: number | undefined;
  readonly resolvedAtMs?: number | undefined;
  readonly dueAtMs?: number | undefined;
  /** Only for a tracker that has both kinds of due value; see `effectiveDueKind`. */
  readonly dueKind?: DueKind | undefined;
  readonly parentKey?: string | undefined;
  /** Linear: the project that is its epic-shaped grouping. */
  readonly projectId?: string | undefined;
  /** The assignees' ids at the tracker; empty only when it said that there is none. Never a name. */
  readonly assigneeIds?: readonly string[] | undefined;
};

export type WorkItemMeta = {
  meta_v: number;
  status_category: TicketStatusCategory;
  issue_type?: string;
  status?: string;
  status_category_raw?: string;
  created_at_ms?: number;
  resolved_at_ms?: number;
  due_at_ms?: number;
  due_kind?: DueKind;
  parent_key?: string;
  project_id?: string;
  assignee_ids?: readonly string[];
};

/**
 * A blank string is the tracker saying "this field exists and is empty", which carries no
 * information; a numeric 0 is a real epoch timestamp and is kept. So both are omitted only when
 * there is nothing to say.
 */
function text<K extends string>(key: K, v: string | undefined): Partial<Record<K, string>> {
  return v === undefined || v === "" ? {} : ({ [key]: v } as Record<K, string>);
}

function value<K extends string, V>(key: K, v: V | undefined): Partial<Record<K, V>> {
  return v === undefined ? {} : ({ [key]: v } as Record<K, V>);
}

/** The key order is part of the contract: stored rows are compared byte for byte. */
export function workItemMetadata(f: WorkItemFields): WorkItemMeta {
  return {
    meta_v: TICKET_META_VERSION,
    ...text("issue_type", f.issueType),
    ...text("status", f.status),
    ...text("status_category_raw", f.statusCategoryRaw),
    status_category: f.statusCategory,
    ...value("created_at_ms", f.createdAtMs),
    ...value("resolved_at_ms", f.resolvedAtMs),
    ...value("due_at_ms", f.dueAtMs),
    ...value("due_kind", f.dueKind),
    ...text("parent_key", f.parentKey),
    ...text("project_id", f.projectId),
    ...value("assignee_ids", f.assigneeIds),
  };
}

const SHARED = [
  "meta_v",
  "status",
  "status_category_raw",
  "status_category",
  "created_at_ms",
  "resolved_at_ms",
  "due_at_ms",
  "parent_key",
  "assignee_ids",
] as const;

/**
 * The keys each mapper writes through `workItemMetadata`. The index-lane census reads writers file
 * by file and cannot follow a key written here, so it takes this table as each row's emissions;
 * `work-item.test.ts` runs the real mappers and fails when the table and the rows disagree.
 */
export const WORK_ITEM_EMITTED_KEYS: Readonly<
  Record<"jira" | "linear" | "monday" | "azure_devops", ReadonlySet<string>>
> = {
  jira: new Set([...SHARED, "issue_type"]),
  linear: new Set([...SHARED, "project_id"]),
  monday: new Set([...SHARED, "due_kind"]),
  azure_devops: new Set([...SHARED, "issue_type"]),
};
