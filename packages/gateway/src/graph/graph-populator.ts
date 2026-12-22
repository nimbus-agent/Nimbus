import type { Database } from "bun:sqlite";
import { readIndexedUserVersion } from "../index/migrations/schema-refusal.ts";
import {
  syncApiEndpointGraph,
  syncCodeSymbolGraph,
  syncDependencyGraph,
  syncObsidianNoteGraph,
} from "./graph-populator/code-sync.ts";
import {
  syncCiRunGraph,
  syncGitCommitGraph,
  syncIssueGraph,
  syncMessageGraph,
  syncPrGraph,
  syncReviewGraph,
} from "./graph-populator/collaboration-sync.ts";
import {
  syncDashboardGraph,
  syncDataModelGraph,
  syncDataQualityTestGraph,
} from "./graph-populator/data-sync.ts";
import { syncErrorIssueGraph, syncTimelineEventGraph } from "./graph-populator/incident-sync.ts";
import { requireAnchorForTrigger, requireModifiedAt } from "./graph-populator/timeline-anchor.ts";
import type { IndexedItemGraphInput, ResolveServiceId } from "./graph-populator/types.ts";
import { isItemLinkedGraphType } from "./relationship-graph.ts";

export { CORRELATION_WINDOW_MS } from "./graph-populator/timeline-correlation.ts";
export type {
  IndexedItemGraphInput,
  ResolveServiceId,
  ResolveServiceIdResult,
} from "./graph-populator/types.ts";

/**
 * Per-item-type graph writers, keyed by `item.type`.
 *
 * A table rather than the fifteen-arm `if` chain this replaces. That chain was over the
 * cognitive-complexity gate (Sonar `S3776`) purely from the count of branches — every arm
 * was the same shape, so there was nothing to understand fifteen times. A lookup also
 * makes the set of handled types readable at a glance and makes adding one a single row.
 *
 * The three timeline types (incident, alert, deployment) share `syncTimelineEventGraph`, differing only
 * in the kind they record and in needing the item's occurrence time; the error-issue and data-quality
 * handlers share only `correlateTrigger`.
 */
const GRAPH_SYNC_BY_TYPE: Readonly<
  Record<
    string,
    (
      db: Database,
      row: IndexedItemGraphInput,
      now: number,
      resolveServiceId?: ResolveServiceId,
    ) => void
  >
> = Object.freeze({
  pr: (db, row, now) => syncPrGraph(db, row, now),
  review: (db, row, now) => syncReviewGraph(db, row, now),
  issue: (db, row, now) => syncIssueGraph(db, row, now),
  message: (db, row, now) => syncMessageGraph(db, row, now),
  git_commit: (db, row, now) => syncGitCommitGraph(db, row, now),
  dependency: (db, row, now) => syncDependencyGraph(db, row, now),
  api_endpoint: (db, row, now) => syncApiEndpointGraph(db, row, now),
  code_symbol: (db, row, now) => syncCodeSymbolGraph(db, row, now),
  obsidian_note: (db, row, now) => syncObsidianNoteGraph(db, row, now),
  data_model: (db, row, now) => syncDataModelGraph(db, row, now),
  dashboard: (db, row, now) => syncDashboardGraph(db, row, now),
  data_quality_test: (db, row, now, resolveServiceId) =>
    syncDataQualityTestGraph(db, row, now, resolveServiceId),
  ci_run: (db, row, now) => syncCiRunGraph(db, row, now),
  error_issue: (db, row, now, resolveServiceId) =>
    syncErrorIssueGraph(db, row, now, resolveServiceId),
  incident: (db, row, now, resolveServiceId) =>
    syncTimelineEventGraph(
      db,
      row,
      "incident",
      requireAnchorForTrigger(db, row, "incident"),
      now,
      resolveServiceId,
    ),
  alert: (db, row, now, resolveServiceId) =>
    syncTimelineEventGraph(
      db,
      row,
      "alert",
      requireAnchorForTrigger(db, row, "alert"),
      now,
      resolveServiceId,
    ),
  deployment: (db, row, now, resolveServiceId) =>
    syncTimelineEventGraph(
      db,
      row,
      "deployment",
      requireModifiedAt(db, row.id),
      now,
      resolveServiceId,
    ),
});

export function syncGraphFromIndexedItem(
  db: Database,
  row: IndexedItemGraphInput,
  resolveServiceId?: ResolveServiceId,
): void {
  if (readIndexedUserVersion(db) < 7) {
    return;
  }
  if (!isItemLinkedGraphType(row.type)) {
    return;
  }
  // `Object.hasOwn`, not a bare index: `row.type` is a string off an indexed row, so a
  // value like "constructor" would otherwise reach Object.prototype and be called.
  if (!Object.hasOwn(GRAPH_SYNC_BY_TYPE, row.type)) {
    return;
  }
  GRAPH_SYNC_BY_TYPE[row.type]?.(db, row, Date.now(), resolveServiceId);
}
