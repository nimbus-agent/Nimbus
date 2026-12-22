// How a recorded state-machine transition is announced to clients. The `configured` flag flip
// announces its own (`configured.ts`).

import { emitConnectorHealthChanged } from "../../ipc/gateway-events.ts";
import type { ConnectorHealthState } from "./types.ts";

export type Transition = {
  readonly connectorId: string;
  /** The stored `health_state` before the transition; `null` for a first observation. */
  readonly fromState: string | null;
  readonly toState: ConnectorHealthState;
  readonly reason: string | null;
  /** A Vault-recovery `unauthenticated` carries its own wording here, as in `lastError`. */
  readonly detail: string | undefined;
  readonly occurredAt: number;
};

/**
 * A transition leaving an already-healthy connector healthy (most commonly a `sync_success`
 * heartbeat) is recorded like any other but NOT announced. "A sync ran" is carried by
 * `sync.completed` (item counts, duration); `connector.healthChanged` is for STATE CHANGES. With
 * ~90 syncables, an unconfigured connector's every run (skipped by `sync/scheduler.ts`'s `runJob`,
 * recorded as a no-op `sync_success`) would otherwise scroll `healthy -> healthy` lines through a
 * fresh install's `nimbus tail` every interval, drowning real transitions, and make the desktop
 * `ConnectorGrid` `patchConnector` with values it holds.
 *
 * The check is on the STATE PAIR, never on the event being a `sync_success`. That keeps a genuine
 * `null -> healthy` first observation announced (fromState is `null`), and keeps a REPEATED FAILURE
 * announced too (`degraded -> degraded` from a second `transient_error`): a repeated failure while
 * failing is information a repeated success while healthy is not.
 */
export function announceTransition(t: Transition): void {
  const isNoOpHealthyHeartbeat = t.fromState === "healthy" && t.toState === "healthy";
  if (isNoOpHealthyHeartbeat) return;
  emitConnectorHealthChanged({
    name: t.connectorId,
    health: t.toState,
    // `reason` is the TRANSITION reason and `degradationReason` the desktop's amber explanation;
    // they must not collapse. Every non-heartbeat transition sets `reason`, success included, so
    // gating on `reason !== null` alone put "sync succeeded" in amber under a GREEN tile
    // (`ConnectorTile.tsx`): emit it only when the state is not healthy. A Vault-recovery
    // `unauthenticated` carries its M4 `detail` here, as in `lastError` (spec §3).
    ...(t.reason === null || t.toState === "healthy"
      ? {}
      : { degradationReason: t.detail ?? t.reason }),
    // `string | null` -> the payload's union; same cast idiom as the snapshot builder.
    fromState: (t.fromState as ConnectorHealthState | null) ?? null,
    reason: t.reason,
    occurredAt: t.occurredAt,
  });
}
