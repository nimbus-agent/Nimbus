/** Whether a connector's health keeps a scheduled run from being dispatched. */

import type { Database } from "bun:sqlite";
import type { ConnectorHealthSnapshot, ConnectorHealthState } from "../../connectors/health.ts";
import type { SyncRuntimeContext } from "../types.ts";
import { liftUnreadablePark } from "../unreadable-park.ts";

export const SKIP_HEALTH_STATES: ReadonlySet<ConnectorHealthState> = new Set([
  "rate_limited",
  "unauthenticated",
  "paused",
]);

export function healthGatePreventsDispatch(
  deps: { db: Database; ctx: Pick<SyncRuntimeContext, "vaultLedger" | "logger"> },
  health: ConnectorHealthSnapshot,
  connectorId: string,
  now: number,
  opts: { logRateLimited: boolean },
): boolean {
  if (!SKIP_HEALTH_STATES.has(health.state)) return false;
  if (liftUnreadablePark(deps.db, health, connectorId, deps.ctx.vaultLedger)) return false;
  if (health.state === "rate_limited") {
    if (health.retryAfter !== undefined && now < health.retryAfter.getTime()) {
      if (opts.logRateLimited) {
        deps.ctx.logger.debug({ msg: "skipped_rate_limited", connectorId });
      }
      return true;
    }
    return false;
  }
  return true;
}
