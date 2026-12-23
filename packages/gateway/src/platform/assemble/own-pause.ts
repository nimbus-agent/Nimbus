import type { Database } from "bun:sqlite";
import { getConnectorHealth, transitionHealth } from "../../connectors/health.ts";
import { loadSchedulerState, setPaused } from "../../sync/scheduler-store.ts";

/** Lifts a pause that a sync's own readiness check recorded, so its first run checks again. The owner's stays. */
export function liftOwnPause(
  db: Database,
  serviceId: string,
  isOwn: (reason: string | null | undefined) => boolean,
): void {
  if (loadSchedulerState(db, serviceId)?.paused !== 1) return;
  if (!isOwn(getConnectorHealth(db, serviceId).lastError)) return;
  setPaused(db, serviceId, false);
  transitionHealth(db, serviceId, { type: "resumed" });
}
