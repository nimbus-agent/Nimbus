// The `configured` flag: whether a credential exists at all, kept apart from how the last attempt went.

import type { Database } from "bun:sqlite";
import { dbRun } from "../../db/write.ts";
import { emitConnectorHealthChanged } from "../../ipc/gateway-events.ts";
import { appendHistory } from "./history.ts";
import {
  buildSnapshot,
  insertHealthRowIfMissing,
  readHealthRow,
  type SyncStateHealthRow,
} from "./rows.ts";
import type { ConnectorHealthSnapshot, ConnectorHealthState, HealthEvent } from "./types.ts";

/**
 * Write the `configured` flag, and log the change.
 *
 * Extracted from `transitionHealth` to keep it under the cognitive-complexity gate (Sonar
 * `S3776`) — it is a self-contained branch that shares nothing with the state machine below it.
 *
 * `health_state` is untouched on purpose: it records how the last REAL attempt went, and removing
 * a credential does not retroactively change that. `buildSnapshot` is where the two columns
 * become the single state a consumer reads.
 *
 * History gets a row only on a CHANGE of an EXISTING row. A connector nobody has configured is
 * skipped on EVERY scheduler tick; appending each time would bury the real transitions under one
 * line per unconfigured service per tick. A `not_configured` event with no row creates the row
 * (configured = 0) silently: the visible state is `not_configured` before and after, so there is
 * nothing to log or announce. The row must exist with configured = 0 before anything else can
 * create it: a later transition on a connector with no row inserts it configured = 1, healthy.
 * (The scheduler's skipped run itself records no `sync_success`.)
 * `configured` with no row stays a no-op: the default already reads as unconfigured.
 */
/** Returns the state it RECORDED, or `null` when nothing changed (the no-op guard). */
function applyConfiguredFlag(
  db: Database,
  connectorId: string,
  current: SyncStateHealthRow | null,
  fromState: string | null,
  nowConfigured: boolean,
  now: number,
): ConnectorHealthState | null {
  if (current === null) {
    if (!nowConfigured) insertHealthRowIfMissing(db, connectorId, 0);
    return null;
  }
  if ((current.configured !== 0) === nowConfigured) return null;
  dbRun(db, "UPDATE sync_state SET configured = ? WHERE connector_id = ?", [
    nowConfigured ? 1 : 0,
    connectorId,
  ]);
  // History carries the DERIVED state, which is what a human reading the log needs. Logging the
  // untouched `health_state` would record "healthy" for the moment a connector stopped being
  // configured at all.
  // ONE derivation, reused by both the history row and the event — a second copy of this ternary
  // is a second place for them to disagree about what the state became.
  const recorded: ConnectorHealthState = nowConfigured
    ? ((fromState as ConnectorHealthState | null) ?? "healthy")
    : "not_configured";
  appendHistory(
    db,
    connectorId,
    fromState,
    recorded,
    nowConfigured ? "credential configured" : "no credential configured",
    now,
  );
  return recorded;
}

/**
 * `transitionHealth`'s `configured` / `not_configured` arm, which replaces the state machine below
 * it entirely: RECORD the flag (`applyConfiguredFlag`), ANNOUNCE it only when it actually changed,
 * then read the row back for the snapshot — the same record-then-announce order as the main path.
 * Split out of `transitionHealth` along that seam to keep it under the cognitive-complexity gate
 * (Sonar `S3776`).
 */
export function transitionConfiguredFlag(
  db: Database,
  connectorId: string,
  event: Extract<HealthEvent, { type: "not_configured" | "configured" }>,
  current: SyncStateHealthRow | null,
  fromState: string | null,
  now: number,
): ConnectorHealthSnapshot {
  const recorded = applyConfiguredFlag(
    db,
    connectorId,
    current,
    fromState,
    event.type === "configured",
    now,
  );
  if (recorded !== null) {
    // The EXTERNALLY VISIBLE previous state, not the raw `health_state` column — that column
    // doesn't move when only `configured` flips, so using it here would print `healthy ->
    // healthy` for exactly the `nimbus connector auth` round trip this event exists to surface.
    // `applyConfiguredFlag` returned non-null, so the flag genuinely changed: for a `configured`
    // event it was previously 0 (visible state was `not_configured`); for `not_configured` it
    // was previously 1 (visible state was whatever `health_state` already said).
    const visibleFromState: ConnectorHealthState | null =
      event.type === "configured"
        ? "not_configured"
        : ((fromState as ConnectorHealthState | null) ?? null);
    const configReason =
      event.type === "configured" ? "credential configured" : "no credential configured";
    emitConnectorHealthChanged({
      name: connectorId,
      health: recorded,
      // Only on the `not_configured` arm, and unconditionally there (`recorded` is ALWAYS
      // `"not_configured"` on that arm — `applyConfiguredFlag` forces it — so this is never
      // "healthy" and needs no extra check). `reason`/`degradationReason` mean different things
      // (see `transitionHealth`'s main switch below) and must not collapse into the same value.
      //
      // A `configured` event's `recorded` is the connector's PRIOR stored `health_state`
      // (`applyConfiguredFlag`'s `fromState ?? "healthy"`), which is not always "healthy" — a
      // row can hold `error`/`degraded`/`rate_limited` while `configured` was `0`. Attaching
      // `configReason` ("credential configured") there would explain an error state with a
      // success message: `recorded === "healthy" ? {} : ...` let exactly that through, since
      // `recorded === "error"` took the `degradationReason` branch too. `configured` never
      // attaches `degradationReason` at all — matching `transitionHealth`'s main path below, which
      // likewise omits it once the destination state is healthy.
      ...(event.type === "not_configured" ? { degradationReason: configReason } : {}),
      fromState: visibleFromState,
      reason: configReason,
      occurredAt: now,
    });
  }
  return buildSnapshot(connectorId, readHealthRow(db, connectorId));
}
