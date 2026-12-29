/** Graph edges for incidents, alerts, deployments and error issues. */

import type { Database } from "bun:sqlite";
import { asRecord } from "../../connectors/unknown-record.ts";
import { nonBlankField } from "../../util/json-values.ts";
import { linkDeploymentToChange } from "../deployment-edges.ts";
import {
  upsertGraphEntity,
  upsertGraphEntityNamespaced,
  upsertGraphRelation,
} from "../relationship-graph.ts";
import { linkActorToEntity, stringArrayField } from "./entities.ts";
import { clearIncomingRelationsOfType, clearRelationsTouchingEntity } from "./relations.ts";
import { occurredAtForTrigger } from "./timeline-anchor.ts";
import {
  correlateTrigger,
  resolveAffectedService,
  syncDeploymentCorrelations,
} from "./timeline-correlation.ts";
import type { IndexedItemGraphInput, ResolveServiceId } from "./types.ts";

/**
 * `person --assigned--> incident` and `person --resolves--> incident` from the
 * emails the connector stored (spec § 5.4).
 *
 * Retirement works differently for the two types, which is the easiest thing
 * here to get wrong:
 *
 * - `assigned` is NOT in CROSS_ITEM_RELATION_TYPES, so the caller's
 *   `clearRelationsTouchingEntity` already retired it — a reassigned incident
 *   self-heals with no extra code.
 * - `resolves` IS in that set, so the generic clear deliberately skipped it and
 *   it must be retired explicitly here.
 *
 * The blanket incoming clear is safe only because no other populator emits
 * `resolves` INTO an `incident`: `syncPrGraph`'s `resolves` edges target
 * `issue` entities exclusively via `findIssueEntityIds`. If a second emitter
 * ever targets incidents, this must become endpoint-scoped.
 */
function syncIncidentPersonEdges(
  db: Database,
  row: IndexedItemGraphInput,
  incidentEntityId: string,
  now: number,
): void {
  clearIncomingRelationsOfType(db, incidentEntityId, "resolves");
  for (const email of stringArrayField(row.metadata, "assignee_emails")) {
    linkActorToEntity(db, row, incidentEntityId, email, "assigned", now);
  }
  // lane-census: scope=incident
  linkActorToEntity(db, row, incidentEntityId, row.metadata["resolved_by_email"], "resolves", now);
}

/**
 * Incidents, alerts and deployments are timeline anchors: the graph needs them as entities so a change can
 * be correlated with what it responded to or caused. `occurredAt` is the source's real OPEN time for a
 * trigger (see `occurredAtForTrigger`) and `modified_at` for a deployment (which every deployment writer
 * sets to the start time).
 *
 * In order: resolve the service, upsert the entity, clear its non-cross-item edges, then the kind's own
 * steps (person edges for an incident only; the correlation for all).
 */
export function syncTimelineEventGraph(
  db: Database,
  row: IndexedItemGraphInput,
  entityType: "incident" | "alert" | "deployment",
  occurredAt: number,
  now: number,
  resolveServiceId: ResolveServiceId | undefined,
): void {
  const affectedService = resolveAffectedService(row, resolveServiceId);
  const entityId = upsertGraphEntity(db, {
    type: entityType,
    externalId: row.id,
    label: row.title,
    service: row.service,
    metadata: { occurredAt, affectedService: affectedService ?? null },
  });
  clearRelationsTouchingEntity(db, entityId);

  if (entityType === "deployment") {
    syncDeploymentCorrelations(db, entityId, occurredAt, affectedService, now);
    linkDeploymentToChange(
      db,
      { id: row.id, service: row.service, metadata: row.metadata },
      entityId,
      now,
    );
    return;
  }
  // BEFORE the correlation's no-service bail-out: that bail is about deploy<->trigger correlation, which
  // needs a service. Attribution does not, and an incident with no bound service is still someone's work.
  if (entityType === "incident") {
    syncIncidentPersonEdges(db, row, entityId, now);
  }
  correlateTrigger(db, entityId, occurredAt, affectedService, now);
}

/**
 * Sentry stores `assignedTo` as a nullable ACTOR OBJECT, not an email string
 * (`connectors/sentry-issue-mapping.ts:87` keeps it raw for exactly this).
 * Only a USER actor maps to a person: Sentry also allows assigning to a team,
 * which has no canonical email, and handing one to `resolvePersonForSync` would
 * mint a junk person row that outlives the sync.
 *
 * Returns the raw email for `linkActorToEntity` to validate — `usableActorEmail`
 * is the single gate and lives there, so this must not re-implement it.
 *
 * The presence of `email` on a user actor is UNVERIFIED against a real Sentry
 * response (spec § 4.4); a shape mismatch therefore yields no edge, never a
 * wrong one.
 */
function sentryAssigneeEmail(metadata: Record<string, unknown>): unknown {
  // lane-census: scope=error_issue
  const actor = asRecord(metadata["assignedTo"]);
  if (actor === undefined) return undefined;
  return nonBlankField(actor, "type") === "user" ? actor["email"] : undefined;
}

/**
 * A Sentry error group. Deliberately NOT an `incident` entity: an error group
 * with a large event count that never paged anyone is not an incident, and
 * counting it as one inflates every downstream contribution brief.
 *
 * `clearRelationsTouchingEntity` removes every edge touching this entity except
 * the four CROSS_ITEM_RELATION_TYPES, so ANY edge a later change wants to keep
 * across re-syncs must be re-emitted HERE, in this function. That includes the
 * `person --assigned--> error_issue` edge the attribution spec calls for — it IS
 * emitted below, and must stay re-emitted after the clear on every future change
 * to this function.
 */
export function syncErrorIssueGraph(
  db: Database,
  row: IndexedItemGraphInput,
  now: number,
  resolveServiceId: ResolveServiceId | undefined,
): void {
  // lane-census: scope=error_issue
  const projectRaw = row.metadata["project"];
  const project = typeof projectRaw === "string" && projectRaw !== "" ? projectRaw : undefined;
  // The anchor and the service are computed FIRST and written into the one entity upsert: see
  // `syncDataQualityTestGraph` for why this must not go through `syncTimelineEventGraph`.
  const occurredAt = occurredAtForTrigger(db, row, "error_issue");
  const affectedService = resolveAffectedService(row, resolveServiceId);

  const entityId = upsertGraphEntity(db, {
    type: "error_issue",
    externalId: row.id,
    label: row.title,
    service: row.service,
    metadata: { project: project ?? null, occurredAt, affectedService: affectedService ?? null },
  });
  clearRelationsTouchingEntity(db, entityId);

  // AFTER the clear, or it wipes what we just wrote. `assigned` is NOT in
  // CROSS_ITEM_RELATION_TYPES, so that generic clear is what retires this edge
  // on re-assignment — no explicit clear needed here, unlike `resolves`.
  linkActorToEntity(db, row, entityId, sentryAssigneeEmail(row.metadata), "assigned", now);

  if (project !== undefined) {
    const serviceId = upsertGraphEntityNamespaced(db, {
      type: "service",
      externalId: `${row.service}:${project}`,
      label: project,
      service: row.service,
      writer: "symbols",
      metadata: {},
    });
    upsertGraphRelation(db, entityId, serviceId, "belongs_to", now);
  }
  correlateTrigger(db, entityId, occurredAt, affectedService, now);
}
