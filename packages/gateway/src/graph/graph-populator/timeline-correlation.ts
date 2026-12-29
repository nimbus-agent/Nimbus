/** The `correlates_with` edges between a deployment and what paged or signalled trouble after it. */

import type { Database } from "bun:sqlite";
import { nonBlankField } from "../../util/json-values.ts";
import { upsertGraphRelation } from "../relationship-graph.ts";
import { clearIncomingRelationsOfType, clearOutgoingRelationsOfType } from "./relations.ts";
import type { IndexedItemGraphInput, ResolveServiceId } from "./types.ts";

/** An incident this long after a deploy of the same service is treated as related. */
export const CORRELATION_WINDOW_MS = 2 * 60 * 60 * 1000;

/**
 * The kinds of graph entity that anchor on an OPEN time and correlate with a deployment of the same service
 * (Phase 10 IC2): what pages someone (`incident`, `alert`) and what signals trouble without paging
 * (`error_issue`, `data_quality_test`). A deployment is the other end of every `correlates_with` edge.
 */
export type TriggerKind = "incident" | "alert" | "error_issue" | "data_quality_test";
type TimelineKind = TriggerKind | "deployment";
const TRIGGER_KINDS: readonly TriggerKind[] = Object.freeze([
  "incident",
  "alert",
  "error_issue",
  "data_quality_test",
]);

type TimelineRow = { id: string; occurred_at: number };

/**
 * Every counterpart within the window — unbounded. The 2-hour same-service
 * window (`CORRELATION_WINDOW_MS`) is itself the only cap: it already bounds
 * the result to genuine activity, so a row cap on top of it is not a safety
 * net. Both call sites clear their entire owned direction before re-emitting
 * (see `correlateTrigger` and `syncDeploymentCorrelations`), so this query's result
 * MUST be the complete in-window set — a truncated re-emit after a full clear
 * silently destroys edges the other side legitimately created. If a service
 * genuinely produces 200 incidents within two hours of a deploy, 200 edges is
 * the correct answer; ranking or truncating for display belongs to a reader
 * (e.g. the `why` agent), where it is visible rather than destructive.
 *
 * Results are still ordered NEAREST-FIRST, purely for determinism now that
 * there is no cap for the ordering to protect. The direction of "nearest"
 * differs per side, which is why it is a parameter rather than a constant. A
 * deployment looks FORWARD (`[D, D+W]`), so nearest is the earliest trigger
 * — `ASC`. A trigger looks BACKWARD (`[T-W, T]`), so nearest is the latest
 * deployment — `DESC`.
 *
 * The `id` tie-break makes the ordering deterministic when two entities share
 * a timestamp; SQLite is stable in practice but does not guarantee it.
 * `counterpartTypes` are bound parameters, never interpolated.
 */
function timelineCounterparts(
  db: Database,
  counterpartTypes: readonly TimelineKind[],
  affectedService: string,
  windowFrom: number,
  windowTo: number,
  nearestFirst: "ASC" | "DESC",
): TimelineRow[] {
  const order = nearestFirst === "ASC" ? "ASC" : "DESC";
  const placeholders = counterpartTypes.map(() => "?").join(", ");
  return db
    .query(
      `SELECT id,
              CAST(json_extract(metadata, '$.occurredAt') AS INTEGER) AS occurred_at
         FROM graph_entity
        WHERE type IN (${placeholders})
          AND json_extract(metadata, '$.affectedService') = ?
          AND CAST(json_extract(metadata, '$.occurredAt') AS INTEGER) BETWEEN ? AND ?
        ORDER BY occurred_at ${order}, id ASC`,
    )
    .all(...counterpartTypes, affectedService, windowFrom, windowTo) as TimelineRow[];
}

/**
 * F1: `resolveServiceId` returning `excluded` means a `ServiceConfig`
 * claimed this item but I-1/F2's deploy-environment gate rejected it — the
 * caller MUST bind nothing, so this must NOT fall back to
 * `metadata.service`. Only `unknown` (nothing in the config map claims the
 * item at all) or no resolver being wired at all falls back, exactly as
 * before this fix. Falling back on `excluded` is precisely the bug F1 fixed:
 * a gate-excluded preview deployment carrying `metadata.service` (e.g. from
 * a future or third-party deploy connector) would otherwise silently
 * re-bind and produce the false causal edge the gate exists to prevent.
 */
export function resolveAffectedService(
  row: IndexedItemGraphInput,
  resolveServiceId: ResolveServiceId | undefined,
): string | undefined {
  const resolution = resolveServiceId?.(row);
  if (resolution === undefined || resolution.kind === "unknown") {
    return nonBlankField(row.metadata, "service");
  }
  return resolution.kind === "bound" ? resolution.serviceId : undefined;
}

/**
 * The shared step of every trigger kind: retire the incoming `correlates_with` edges, then (given a service
 * and an open time) re-emit `deployment --correlates_with--> trigger` for each deployment of the same
 * service in `[occurredAt - W, occurredAt]`, nearest first.
 *
 * The clear comes BEFORE the no-service bail-out. A trigger that previously had a service (and so had
 * edges pointing at it) and is re-synced without one would otherwise return early and leave the graph
 * asserting "this deploy caused that" while the trigger no longer claims any service. The pair is
 * load-bearing because `clearRelationsTouchingEntity` skips `correlates_with` entirely: each side owns one
 * direction (a deployment its outgoing edges, a trigger its incoming ones), and only that entity's own sync
 * knows its current window and service. A null service or open time correlates with nothing.
 *
 * This is deliberately NOT `syncTimelineEventGraph`: that function upserts the entity and clears every
 * non-cross-item edge, which would destroy the `monitors` and `belongs_to` edges the error-issue and
 * data-quality handlers have just written.
 */
export function correlateTrigger(
  db: Database,
  entityId: string,
  occurredAt: number | null,
  affectedService: string | undefined,
  now: number,
): void {
  clearIncomingRelationsOfType(db, entityId, "correlates_with");
  if (affectedService === undefined || occurredAt === null) return;
  // An edge is always directed deployment -> trigger, and a trigger syncing after its deploy must create it.
  for (const dep of timelineCounterparts(
    db,
    ["deployment"],
    affectedService,
    occurredAt - CORRELATION_WINDOW_MS,
    occurredAt,
    "DESC", // backward window: nearest deploy is the latest before the trigger
  )) {
    upsertGraphRelation(db, dep.id, entityId, "correlates_with", now);
  }
}

/** The deployment side of the same edges: its outgoing `correlates_with`, re-emitted forward. */
export function syncDeploymentCorrelations(
  db: Database,
  entityId: string,
  occurredAt: number,
  affectedService: string | undefined,
  now: number,
): void {
  clearOutgoingRelationsOfType(db, entityId, "correlates_with");
  if (affectedService === undefined) return;
  for (const trigger of timelineCounterparts(
    db,
    TRIGGER_KINDS,
    affectedService,
    occurredAt,
    occurredAt + CORRELATION_WINDOW_MS,
    "ASC", // forward window: nearest trigger is the earliest after the deploy
  )) {
    upsertGraphRelation(db, entityId, trigger.id, "correlates_with", now);
  }
}
