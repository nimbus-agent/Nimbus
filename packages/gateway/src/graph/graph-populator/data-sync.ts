/** Graph edges for warehouse and BI items: data models, dashboards and data quality tests. */

import type { Database } from "bun:sqlite";
import { dbRun } from "../../db/write.ts";
import { nonBlankField } from "../../util/json-values.ts";
import {
  ensureGraphEntity,
  upsertGraphEntity,
  upsertGraphRelation,
} from "../relationship-graph.ts";
import { stringArrayField } from "./entities.ts";
import { clearRelationsTouchingEntity } from "./relations.ts";
import { occurredAtForTrigger } from "./timeline-anchor.ts";
import { correlateTrigger, resolveAffectedService } from "./timeline-correlation.ts";
import type { IndexedItemGraphInput, ResolveServiceId } from "./types.ts";

export function syncDataModelGraph(db: Database, row: IndexedItemGraphInput, now: number): void {
  const key = nonBlankField(row.metadata, "dataModelKey") ?? row.id;
  const modelId = upsertGraphEntity(db, {
    type: "data_model",
    externalId: key,
    label: row.title,
    service: row.service,
  });
  // Clear only the derived_from edges THIS handler owns (from_id = modelId).
  // Do NOT call clearRelationsTouchingEntity — the data_model node is SHARED
  // across connectors, and upstream_refs (written by syncDashboardGraph) and
  // monitors (written by syncDataQualityTestGraph) edges must not be deleted.
  dbRun(db, "DELETE FROM graph_relation WHERE from_id = ? AND type = 'derived_from'", [modelId]);
  for (const upstream of stringArrayField(row.metadata, "derivedFromKeys")) {
    const upId = ensureGraphEntity(db, {
      type: "data_model",
      externalId: upstream,
      label: upstream,
      service: null,
    });
    upsertGraphRelation(db, modelId, upId, "derived_from", now);
  }
}

export function syncDashboardGraph(db: Database, row: IndexedItemGraphInput, now: number): void {
  const dashId = upsertGraphEntity(db, {
    type: "dashboard",
    externalId: row.id,
    label: row.title,
    service: row.service,
  });
  clearRelationsTouchingEntity(db, dashId);
  for (const upstream of stringArrayField(row.metadata, "upstreamDataModelKeys")) {
    // Use ensureGraphEntity so a tableau/powerbi reference stub does NOT
    // overwrite the service/label of a real snowflake data_model node.
    const modelId = ensureGraphEntity(db, {
      type: "data_model",
      externalId: upstream,
      label: upstream,
      service: null,
    });
    upsertGraphRelation(db, modelId, dashId, "upstream_refs", now);
  }
}

export function syncDataQualityTestGraph(
  db: Database,
  row: IndexedItemGraphInput,
  now: number,
  resolveServiceId: ResolveServiceId | undefined,
): void {
  // The anchor and the service are computed FIRST and written into the metadata this function already
  // upserts: a second entity upsert (what `syncTimelineEventGraph` does) would clear the `monitors` edges
  // written below.
  const occurredAt = occurredAtForTrigger(db, row, "data_quality_test");
  const affectedService = resolveAffectedService(row, resolveServiceId);
  const dqId = upsertGraphEntity(db, {
    type: "data_quality_test",
    externalId: row.id,
    label: row.title,
    service: row.service,
    metadata: { occurredAt, affectedService: affectedService ?? null },
  });
  clearRelationsTouchingEntity(db, dqId);
  for (const table of stringArrayField(row.metadata, "monitoredDataModelKeys")) {
    // Use ensureGraphEntity so a montecarlo/bigeye reference stub does NOT
    // overwrite the service/label of a real snowflake data_model node.
    const modelId = ensureGraphEntity(db, {
      type: "data_model",
      externalId: table,
      label: table,
      service: null,
    });
    upsertGraphRelation(db, dqId, modelId, "monitors", now);
  }
  correlateTrigger(db, dqId, occurredAt, affectedService, now);
}
