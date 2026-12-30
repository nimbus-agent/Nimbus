import type { Database } from "bun:sqlite";
import {
  credentialsReusedFrom,
  normalizeConnectorServiceId,
} from "../../connectors/connector-catalog.ts";
import { getConnectorHealth } from "../../connectors/health.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import type { SyncScheduler } from "../../sync/scheduler.ts";
import { UnauthenticatedError } from "../../sync/types.ts";
import {
  ConnectorRpcError,
  refuseRetiredConnector,
  requireRegisteredSchedulerServiceId,
} from "../connector-rpc-shared.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "./context.ts";

export function emitConfigChanged(
  notify: ((method: string, params: Record<string, unknown>) => void) | undefined,
  localIndex: LocalIndex,
  serviceId: string,
): void {
  if (notify === undefined) return;
  const statuses = localIndex.persistedConnectorStatuses(serviceId);
  const current = statuses[0];
  if (current === undefined) return;
  notify("connector.configChanged", {
    service: serviceId,
    intervalMs: current.intervalMs,
    depth: current.depth,
    enabled: current.enabled,
  });
}

export function resumeConnector(
  id: string,
  syncScheduler: SyncScheduler | undefined,
  localIndex: LocalIndex,
): void {
  if (syncScheduler === undefined) {
    localIndex.resumeConnectorSync(id);
  } else {
    syncScheduler.resume(id);
  }
}

export function pauseConnector(
  id: string,
  syncScheduler: SyncScheduler | undefined,
  localIndex: LocalIndex,
): void {
  if (syncScheduler === undefined) {
    localIndex.pauseConnectorSync(id);
  } else {
    syncScheduler.pause(id);
  }
}

export function handleConnectorPause(ctx: ConnectorRpcHandlerContext): ConnectorRpcHit {
  const { rec, localIndex, syncScheduler, notify } = ctx;
  const id = requireRegisteredSchedulerServiceId(rec, localIndex);
  if (syncScheduler === undefined) {
    localIndex.pauseConnectorSync(id);
  } else {
    syncScheduler.pause(id);
  }
  emitConfigChanged(notify, localIndex, id);
  return { kind: "hit", value: { ok: true } };
}

export function handleConnectorResume(ctx: ConnectorRpcHandlerContext): ConnectorRpcHit {
  const { rec, localIndex, syncScheduler, notify } = ctx;
  refuseRetiredConnector(rec);
  const id = requireRegisteredSchedulerServiceId(rec, localIndex);
  if (syncScheduler === undefined) {
    localIndex.resumeConnectorSync(id);
  } else {
    syncScheduler.resume(id);
  }
  emitConfigChanged(notify, localIndex, id);
  return { kind: "hit", value: { ok: true } };
}

/** A forced run would wait, without a word, until the service takes requests again; the schedule does that anyway. */
function refuseWhileRateLimited(db: Database, id: string): void {
  const health = getConnectorHealth(db, id);
  const waitMs = (health.retryAfter?.getTime() ?? 0) - Date.now();
  if (health.state !== "rate_limited" || waitMs <= 0) return;
  const minutes = Math.ceil(waitMs / 60_000);
  const why = health.lastError === undefined ? "" : ` (${health.lastError})`;
  throw new ConnectorRpcError(
    -32603,
    `${id} is rate limited for about ${String(minutes)} more minute${minutes === 1 ? "" : "s"}${why}. ` +
      "Nimbus syncs it again by itself after that.",
  );
}

/** A refused sign-in names the command that fixes it; any other failure is passed on as it is. */
function explainSyncFailure(id: string, err: unknown): unknown {
  const connector = normalizeConnectorServiceId(id);
  if (connector === null || !(err instanceof UnauthenticatedError)) return err;
  const account = credentialsReusedFrom(connector) ?? connector;
  return new ConnectorRpcError(
    -32603,
    `${err.message}\nSign in again: nimbus connector auth ${account}`,
  );
}

export async function handleConnectorSync(
  ctx: ConnectorRpcHandlerContext,
): Promise<ConnectorRpcHit> {
  const { rec, localIndex, syncScheduler } = ctx;
  refuseRetiredConnector(rec);
  const id = requireRegisteredSchedulerServiceId(rec, localIndex);
  if (syncScheduler === undefined) {
    throw new ConnectorRpcError(-32603, "Sync scheduler is not available");
  }
  refuseWhileRateLimited(localIndex.getDatabase(), id);
  // `full` is applied by the scheduler as the forced run starts, not here: a run already in
  // flight would write its cursor back over a clear made now.
  const opts = { full: rec?.["full"] === true };
  if (rec?.["wait"] === false) {
    syncScheduler.enqueueForceSync(id, opts);
    // `accepted` tells the caller that this gateway knows `wait`; an older one answers when it is done.
    return { kind: "hit", value: { ok: true, accepted: true } };
  }
  try {
    await syncScheduler.forceSync(id, opts);
  } catch (err) {
    throw explainSyncFailure(id, err);
  }
  return { kind: "hit", value: { ok: true } };
}
