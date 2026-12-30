/** What a finished run leaves behind: telemetry, the scheduler row, the health transition and notices. */

import type { Database } from "bun:sqlite";
import { transitionHealth } from "../../connectors/health.ts";
import { isDatabaseLocked } from "../../db/write.ts";
import { unauthenticatedHealthEvent } from "../configured-probe.ts";
import { recordSuccessfulRun } from "../connector-sync-state.ts";
import type { SchedulerStateRepository, SchedulerStateRow } from "../scheduler-state-repository.ts";
import { recordStoppedEarly } from "../stopped-early.ts";
import {
  RateLimitError,
  SyncRequestFailedError,
  type SyncResult,
  UnauthenticatedError,
} from "../types.ts";
import { lostAuthNotification } from "../unreadable-park.ts";
import { syncFailureUserMessage } from "./failure-text.ts";

const MAX_BACKOFF_MS = 30 * 60 * 1000;
/** The failed runs in a row after which the owner is told, once. */
const NOTIFY_AFTER_FAILURES = 5;

function clampBackoffBaseMs(failures: number): number {
  const base = 5000 * 2 ** Math.max(0, failures - 1);
  return Math.min(MAX_BACKOFF_MS, base);
}

/** `sync_telemetry.items_dropped` for a successful run: the three `dropped` counts summed, else 0. */
function droppedTotal(result: SyncResult): number {
  const d = result.dropped;
  if (d === undefined) return 0;
  const sum = d.undeclaredType + d.malformed + d.oversized;
  return Number.isFinite(sum) && sum > 0 ? Math.floor(sum) : 0;
}

export type RunRecorderDeps = {
  db: Database;
  sched: SchedulerStateRepository;
  random: () => number;
  notify: ((title: string, body: string) => Promise<void>) | undefined;
};

export class RunRecorder {
  constructor(private readonly deps: RunRecorderDeps) {}

  /** Records a run that returned, and says how long it took. */
  success(
    serviceId: string,
    row: SchedulerStateRow,
    startedAt: number,
    result: SyncResult,
  ): number {
    const durationMs = Date.now() - startedAt;
    const bytes =
      result.bytesTransferred !== undefined && Number.isFinite(result.bytesTransferred)
        ? Math.floor(result.bytesTransferred)
        : null;
    this.deps.sched.insertSyncTelemetry({
      service: serviceId,
      startedAt,
      durationMs,
      itemsUpserted: result.itemsUpserted,
      itemsDeleted: result.itemsDeleted,
      bytesTransferred: bytes,
      hadMore: result.hasMore,
      errorMsg: null,
      itemsDropped: droppedTotal(result),
    });

    const now = Date.now();
    const nextInterval = now + this.intervalMs(serviceId, row);
    const nextSyncAt = result.nextSyncAt ?? (result.hasMore ? now : nextInterval);

    this.deps.sched.recordRun({
      serviceId,
      cursor: result.cursor,
      lastSyncAt: now,
      nextSyncAt,
      status: "ok",
      errorMsg: null,
      consecutiveFailures: 0,
    });

    transitionHealth(this.deps.db, serviceId, { type: "sync_success" });
    recordSuccessfulRun(this.deps.db, serviceId, now);
    recordStoppedEarly(this.deps.db, serviceId, result.truncated);
    return durationMs;
  }

  /**
   * Records a run that was skipped because the connector has no credential. Nothing was synced, so
   * nothing here says a sync happened: no telemetry row (a duration for it fed `telemetry show`
   * and the anomaly detector), no `sync_success` transition (it logged `healthy` in the health
   * history), and no sync time: `last_sync_at` is cleared here as `sync_state`'s stamp is cleared
   * by `recordSuccessfulRun`, which also removes the time an older version stamped for each skip.
   * The scheduler row is left clean and the next look is one normal interval away. The caller
   * has already recorded `not_configured`.
   */
  skippedUnconfigured(serviceId: string, row: SchedulerStateRow): void {
    const now = Date.now();
    this.deps.sched.recordRun({
      serviceId,
      cursor: row.cursor,
      lastSyncAt: null,
      nextSyncAt: now + this.intervalMs(serviceId, row),
      status: "ok",
      errorMsg: null,
      consecutiveFailures: 0,
    });
    recordSuccessfulRun(this.deps.db, serviceId, now);
  }

  /**
   * Records a run that threw (the sync, or the pre-sync configured probe or egress append), and
   * returns what its force waiters are rejected with. Rate-limited and unauthenticated runs are
   * recorded as such, a request the service refused as {@link requestFailed}; anything else as a
   * sync failure.
   *
   * A run that is `superseded` used a credential a sign-in has since replaced: only its telemetry is
   * written, so that the row, the health and the owner's notices stay as the sign-in left them.
   */
  thrown(
    serviceId: string,
    row: SchedulerStateRow,
    startedAt: number,
    err: unknown,
    superseded: boolean,
  ): unknown {
    if (superseded) return this.telemetryOnly(serviceId, startedAt, err);
    // A run that committed pages before the stop names the last committed page's cursor, so the
    // next run resumes there. Only the cursor moves: the arms below are unchanged, so the run is
    // still recorded as rate-limited / unauthenticated, never as a success. Without the
    // field (the Discord sync and extensions set it) nothing is written here.
    if (
      (err instanceof RateLimitError || err instanceof UnauthenticatedError) &&
      err.resumeCursor !== undefined
    ) {
      this.deps.sched.writeCursor(serviceId, err.resumeCursor);
    }
    if (err instanceof RateLimitError) {
      transitionHealth(this.deps.db, serviceId, {
        type: "rate_limited",
        retryAfter: err.retryAfter,
        ...(err.reason === undefined ? {} : { reason: err.reason }),
      });
      // The status then names the time it goes on. A stopped service has no next sync to name.
      if (row.status !== "error") {
        this.deps.sched.writeNextSyncAt(serviceId, err.retryAfter.getTime());
      }
      this.aborted(serviceId, startedAt, err.message);
      return err;
    }
    if (err instanceof UnauthenticatedError) {
      transitionHealth(this.deps.db, serviceId, unauthenticatedHealthEvent(err));
      void this.deps.notify?.(...lostAuthNotification(serviceId, err));
      this.aborted(serviceId, startedAt, err.message);
      return err;
    }
    if (err instanceof SyncRequestFailedError) {
      this.requestFailed(serviceId, row, startedAt, err);
      return err;
    }
    const msg = syncFailureUserMessage(err);
    this.failure(serviceId, row, startedAt, msg, isDatabaseLocked(err));
    return new Error(msg);
  }

  private telemetryOnly(serviceId: string, startedAt: number, err: unknown): unknown {
    const named =
      err instanceof RateLimitError ||
      err instanceof UnauthenticatedError ||
      err instanceof SyncRequestFailedError;
    const msg = named ? err.message : syncFailureUserMessage(err);
    this.aborted(serviceId, startedAt, msg);
    return named ? err : new Error(msg);
  }

  /**
   * A run whose main request failed. The connector keeps its own interval and is never stopped:
   * a service that is down for a while must not switch it off. So the status is `backoff` however
   * many runs fail (`error` is never dispatched), and the next good run heals it.
   */
  private requestFailed(
    serviceId: string,
    row: SchedulerStateRow,
    startedAt: number,
    err: SyncRequestFailedError,
  ): void {
    const msg = err.message;
    const failures = row.consecutive_failures + 1;
    this.aborted(serviceId, startedAt, msg);
    const nextSyncAt = Date.now() + this.intervalMs(serviceId, row);
    this.deps.sched.recordRun({
      serviceId,
      cursor: err.resumeCursor ?? row.cursor,
      lastSyncAt: row.last_sync_at,
      nextSyncAt,
      status: "backoff",
      errorMsg: msg,
      consecutiveFailures: failures,
    });
    transitionHealth(this.deps.db, serviceId, {
      type: "transient_error",
      error: msg,
      attempt: failures,
      retryAt: new Date(nextSyncAt),
    });
    if (failures === NOTIFY_AFTER_FAILURES) {
      void this.deps.notify?.(
        "Nimbus sync is failing",
        `Service "${serviceId}" keeps failing. Nimbus keeps trying.`,
      );
    }
  }

  /**
   * After five failures in a row the service is stopped, unless the index was only locked by another
   * writer: that says nothing about the service, so it keeps a next sync, further apart each time.
   */
  private failure(
    serviceId: string,
    row: SchedulerStateRow,
    startedAt: number,
    msg: string,
    locked: boolean,
  ): void {
    const failures = row.consecutive_failures + 1;
    this.aborted(serviceId, startedAt, msg);
    if (failures >= 5 && !locked) {
      this.deps.sched.recordRun({
        serviceId,
        cursor: row.cursor,
        lastSyncAt: row.last_sync_at,
        nextSyncAt: null,
        status: "error",
        errorMsg: msg,
        consecutiveFailures: failures,
      });
      void this.deps.notify?.(
        "Nimbus sync failed",
        `Service "${serviceId}" stopped after repeated failures.`,
      );
      transitionHealth(this.deps.db, serviceId, { type: "persistent_error", error: msg });
    } else {
      const delay = this.backoffDelayMs(failures);
      this.deps.sched.recordRun({
        serviceId,
        cursor: row.cursor,
        lastSyncAt: row.last_sync_at,
        nextSyncAt: Date.now() + delay,
        status: "backoff",
        errorMsg: msg,
        consecutiveFailures: failures,
      });
      transitionHealth(this.deps.db, serviceId, {
        type: "transient_error",
        error: msg,
        attempt: failures,
      });
    }
  }

  /** The interval of now, not of the run's start: the owner may have changed it during the run. */
  private intervalMs(serviceId: string, row: SchedulerStateRow): number {
    return this.deps.sched.loadState(serviceId)?.interval_ms ?? row.interval_ms;
  }

  /** The telemetry of a run that wrote nothing into the index. */
  private aborted(serviceId: string, startedAt: number, errorMsg: string): void {
    const durationMs = Date.now() - startedAt;
    this.deps.sched.insertSyncTelemetry({
      service: serviceId,
      startedAt,
      durationMs,
      itemsUpserted: 0,
      itemsDeleted: 0,
      bytesTransferred: null,
      hadMore: false,
      errorMsg,
      itemsDropped: 0,
    });
  }

  private backoffDelayMs(failures: number): number {
    const capped = clampBackoffBaseMs(failures);
    const jitter = 0.8 + this.deps.random() * 0.4;
    return Math.min(MAX_BACKOFF_MS, Math.floor(capped * jitter));
  }
}
