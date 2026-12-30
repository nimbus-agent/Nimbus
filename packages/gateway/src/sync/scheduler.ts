import type { Database } from "bun:sqlite";
import { transitionHealth } from "../connectors/health.ts";
import { probeConnectorConfigured } from "./configured-probe.ts";
import { isOnline } from "./connectivity.ts";
import { reconcileConnectorSyncState } from "./connector-sync-state.ts";
import { type ProgressHooks, RunProgressBook, type SyncProgress } from "./run-progress.ts";
import { ConnectivityWatch } from "./scheduler/connectivity-watch.ts";
import { DEFAULT_SCHEDULER_CONFIG, SyncDisabledError } from "./scheduler/defaults.ts";
import {
  canStartJob,
  type DispatchDeps,
  dueServiceIds,
  resolveRunJobContext,
} from "./scheduler/dispatch-rules.ts";
import { HistoryFloors } from "./scheduler/history-floors.ts";
import {
  type Job,
  JobQueue,
  markCredentialReplaced,
  promiseWaiter,
  settleJob,
} from "./scheduler/job-queue.ts";
import type { SyncSchedulerOptions } from "./scheduler/options-types.ts";
import { preflightRefusal } from "./scheduler/preflight.ts";
import {
  endRunProgress,
  type ProgressSource,
  progressByService,
} from "./scheduler/progress-view.ts";
import { RunRecorder } from "./scheduler/run-recorder.ts";
import { spreadOverdueSyncs } from "./scheduler/startup-due.ts";
import { connectorDepth, syncStatuses } from "./scheduler/status-view.ts";
import { buildServiceContext, type RunExtras } from "./scheduler-run-context.ts";
import {
  type SchedulerStateRepository,
  type SchedulerStateRow,
  SqliteSchedulerStateRepository,
} from "./scheduler-state-repository.ts";
import type {
  Syncable,
  SyncContext,
  SyncResult,
  SyncRuntimeContext,
  SyncSchedulerConfig,
  SyncStatus,
} from "./types.ts";

export {
  pauseIfPreflightRefuses,
  preflightRefusal,
  resumeOrPauseForConfinement,
} from "./scheduler/preflight.ts";

export class SyncScheduler {
  private readonly db: Database;
  private readonly sched: SchedulerStateRepository;
  private readonly ctx: SyncRuntimeContext;
  private readonly config: SyncSchedulerConfig;
  private readonly records: RunRecorder;
  private readonly connectivity: ConnectivityWatch;

  private readonly connectors = new Map<string, Syncable>();
  private readonly inFlight = new Set<string>();
  /** The job currently running per service; set and cleared alongside `inFlight`. */
  private readonly running = new Map<string, Job>();
  private readonly queue = new JobQueue();
  private readonly book: RunProgressBook;
  private runningGlobal = 0;
  private tickHandle: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private stopped = false;

  private readonly floors = new HistoryFloors();

  private readonly onConnectorSyncSuccess:
    | ((serviceId: string, result: SyncResult, durationMs: number) => void)
    | undefined;
  private readonly appendSyncEgress:
    | ((row: { destination: string; sourceType: "sync"; method: string }) => void)
    | undefined;
  private readonly syncDisabled: boolean;
  /** Connectors `unregister` took out, for `reinstate`. */
  private readonly withdrawn = new Map<string, Syncable>();

  constructor(
    syncContext: SyncRuntimeContext,
    config?: Partial<SyncSchedulerConfig>,
    options?: SyncSchedulerOptions,
  ) {
    this.db = syncContext.db;
    this.sched =
      options?.schedulerStateRepository ?? new SqliteSchedulerStateRepository(syncContext.db);
    this.ctx = syncContext;
    this.book = new RunProgressBook(options?.now);
    this.config = { ...DEFAULT_SCHEDULER_CONFIG, ...config };
    this.records = new RunRecorder({
      db: this.db,
      sched: this.sched,
      random: options?.random ?? Math.random,
      notify: options?.notify,
    });
    this.onConnectorSyncSuccess = options?.onConnectorSyncSuccess;
    const probeHost = options?.connectivityProbeHost;
    this.connectivity = new ConnectivityWatch({
      db: this.db,
      isOnline: options?.isOnline ?? (() => isOnline(probeHost)),
      serviceIds: () => this.connectors.keys(),
      isStopped: () => this.stopped,
      onOnline: () => {
        if (this.started && !this.stopped) {
          this.tick();
        }
      },
      initialOnline: options?.initialOnline ?? true,
    });
    this.appendSyncEgress = options?.appendSyncEgress;
    this.syncDisabled = options?.syncDisabled === true;
  }

  /**
   * The registered connector for `serviceId`, or `undefined` when nothing this scheduler knows
   * about serves it (a service not wired up in this binary at all — distinct from a host simply
   * being unclaimed, which the fetch-host boundary refuses before this lookup is ever reached).
   *
   * A public reader rather than a new construction: `sync/targeted-fetch.ts`'s `syncableFor` dep
   * reads THIS scheduler's own registered connector, so a targeted fetch and a scheduled sync agree
   * on which `Syncable` a service resolves to.
   */
  syncableFor(serviceId: string): Syncable | undefined {
    return this.connectors.get(serviceId);
  }

  /**
   * The `SyncContext` a targeted fetch's `fetchOne` should run with — the SAME shape `runJob`
   * builds for a scheduled sync (this scheduler's own `ctx`, with `depth` resolved per service),
   * so a targeted fetch shares depth enforcement and the rate-limiter bucket with scheduled syncs
   * rather than constructing a parallel context: `buildServiceContext` builds every one.
   */
  private contextForService(serviceId: string, extras?: RunExtras): SyncContext {
    return buildServiceContext(this.ctx, serviceId, connectorDepth(this.db, serviceId), extras);
  }

  syncContextFor(serviceId: string): SyncContext {
    return this.contextForService(serviceId);
  }

  register(connector: Syncable, intervalOverrideMs?: number): void {
    if (this.syncDisabled) {
      return;
    }
    const now = Date.now();
    const existing = this.sched.loadState(connector.serviceId);
    const interval = intervalOverrideMs ?? existing?.interval_ms ?? connector.defaultIntervalMs;
    const updateInterval = intervalOverrideMs !== undefined;
    this.sched.upsertRegistration(connector.serviceId, interval, now, updateInterval);
    this.connectors.set(connector.serviceId, connector);
    this.withdrawn.delete(connector.serviceId);
    if (this.started) {
      this.tick();
    }
  }

  unregister(serviceId: string): void {
    const connector = this.connectors.get(serviceId);
    if (connector !== undefined) this.withdrawn.set(serviceId, connector);
    this.connectors.delete(serviceId);
    const removed = this.queue.removeService(serviceId);
    this.book.clear(serviceId);
    // Reject at once rather than when the in-flight run returns: the queued jobs will never run,
    // and the running one's outcome is discarded by `wasWithdrawnMidRun`.
    const removedErr = new Error("Connector removed");
    for (const job of removed) {
      settleJob(job, removedErr);
    }
    const runningJob = this.running.get(serviceId);
    if (runningJob !== undefined) {
      runningJob.withdrawn = true;
      settleJob(runningJob, removedErr);
    }
  }

  /** Puts a connector `unregister` took out back on the schedule; nothing when it was not taken out. */
  reinstate(serviceId: string): void {
    const connector = this.withdrawn.get(serviceId);
    if (connector !== undefined) this.register(connector);
  }

  /** The credential of these services changed: what their running jobs fail with no longer counts. */
  credentialReplaced(serviceIds: readonly string[]): void {
    markCredentialReplaced(this.running, serviceIds);
  }

  setInterval(serviceId: string, intervalMs: number): void {
    if (!Number.isFinite(intervalMs) || intervalMs < 1) {
      throw new Error("intervalMs must be a positive finite number");
    }
    this.sched.writeIntervalMs(serviceId, intervalMs);
  }

  start(): void {
    if (this.syncDisabled) {
      return;
    }
    if (this.started || this.stopped) {
      return;
    }
    this.started = true;
    const now = Date.now();
    if (!this.config.catchUpOnRestart) {
      spreadOverdueSyncs(this.sched, this.connectors.keys(), now);
    }
    void reconcileConnectorSyncState(this.db, this.connectors.keys(), this.ctx);
    void this.connectivity.probe();
    this.tickHandle = setInterval(() => {
      this.tick();
    }, 25);
    this.tick();
  }
  async stop(): Promise<void> {
    this.stopped = true;
    // A queued job will never be pumped now: reject its force waiters instead of leaving them
    // hanging. Running jobs are drained below and settle with their own outcome.
    const stoppedErr = new Error("Scheduler stopped");
    for (const job of this.queue.jobs()) {
      settleJob(job, stoppedErr);
    }
    if (this.tickHandle !== null) {
      clearInterval(this.tickHandle);
      this.tickHandle = null;
    }
    this.connectivity.cancelRecheck();
    while (this.runningGlobal > 0) {
      await new Promise((r) => setTimeout(r, 10)); // NOSONAR S9382: drain poll - re-checks runningGlobal every 10 ms until in-flight jobs finish; there is no independent work to overlap
    }
    this.book.clearAll();
  }

  pause(serviceId: string, reason?: string): void {
    this.sched.writePaused(serviceId, true);
    if (!this.inFlight.has(serviceId)) this.book.clear(serviceId);
    transitionHealth(this.db, serviceId, {
      type: "paused",
      ...(reason === undefined ? {} : { reason }),
    });
  }

  resume(serviceId: string): void {
    this.sched.writePaused(serviceId, false);
    transitionHealth(this.db, serviceId, { type: "resumed" });
    if (this.started) {
      this.tick();
    }
  }

  /**
   * Arm a one-shot cold-start floor for `serviceId`'s next run. Call it
   * immediately before `forceSync(serviceId)`; a successful run consumes it,
   * a rate-limited or failed one keeps it for the retry. A run that started
   * before it was armed did not read it, so that run's success does not
   * consume it: the floor still reaches the forced run queued behind it.
   */
  setHistoryFloor(serviceId: string, floorMs: number): void {
    this.floors.set(serviceId, floorMs);
  }

  /**
   * Run `serviceId` now and settle when a run that STARTED AFTER this call has finished its first
   * page.
   *
   * Invariants: a running job is never joined — a request made while any run of the service is in
   * flight (scheduled, continuation or forced) gets one follow-up run, which reads the state and
   * credentials written up to the moment it starts. Requests made while that follow-up is still
   * queued coalesce into it. `full: true` clears the persisted cursor as that run starts, so a
   * cursor an in-flight run writes back after the request cannot leak into it.
   */
  async forceSync(serviceId: string, opts?: { full?: boolean }): Promise<void> {
    this.refuseForce(serviceId);
    const full = opts?.full === true;
    return new Promise((resolve, reject) => {
      // The queue never holds a running job, so a force job found in it has not started yet.
      this.queue.requestForce(serviceId, promiseWaiter(resolve, reject), full);
      this.pump();
    });
  }

  /** `forceSync` for a caller that does not wait: refused the same way, its outcome is in the status. */
  enqueueForceSync(serviceId: string, opts?: { full?: boolean }): void {
    this.refuseForce(serviceId);
    this.queue.requestForce(serviceId, () => undefined, opts?.full === true);
    this.pump();
  }

  private refuseForce(serviceId: string): void {
    if (this.syncDisabled) throw new SyncDisabledError(serviceId);
    // Nothing will ever pump this request: reject rather than hang.
    if (this.stopped) throw new Error("Scheduler stopped");
  }

  /** The syncs that run or wait for their turn, by service. */
  progress(): Map<string, SyncProgress> {
    return this.stopped ? new Map() : progressByService(this.progressSource());
  }

  private progressSource(): ProgressSource {
    const canStart = (job: Job): boolean => canStartJob(this.dispatch(), job);
    return { book: this.book, inFlight: this.inFlight, queued: this.queue.jobs(), canStart };
  }

  getStatus(serviceId?: string): SyncStatus[] {
    if (serviceId !== undefined && serviceId !== "" && !this.connectors.has(serviceId)) {
      return [];
    }
    const ids =
      serviceId !== undefined && serviceId !== ""
        ? [serviceId]
        : [...this.connectors.keys()].sort((a, b) => a.localeCompare(b));
    return syncStatuses(this.db, this.sched, ids, this.inFlight);
  }

  private tick(): void {
    if (this.stopped || this.syncDisabled) {
      return;
    }
    if (!this.connectivity.online) {
      this.connectivity.scheduleRecheck();
      return;
    }
    const busy = (id: string): boolean => this.inFlight.has(id) || this.queue.has(id);
    for (const id of dueServiceIds(this.dispatch(), this.connectors.keys(), busy, Date.now())) {
      this.queue.pushScheduled(id);
    }
    this.pump();
  }

  private dispatch(): DispatchDeps {
    return { db: this.db, ctx: this.ctx, sched: this.sched };
  }

  private pump(): void {
    if (this.stopped || this.syncDisabled) {
      return;
    }
    while (this.runningGlobal < this.config.maxConcurrentSyncs) {
      const job = this.queue.takeFirst(
        (j) => !this.inFlight.has(j.serviceId) && canStartJob(this.dispatch(), j),
      );
      if (job === undefined) {
        break;
      }
      this.inFlight.add(job.serviceId);
      this.running.set(job.serviceId, job);
      this.runningGlobal++;
      const hooks = this.book.begin(job.serviceId, job.reason);
      void this.runJob(job, hooks).finally(() => {
        this.inFlight.delete(job.serviceId);
        this.running.delete(job.serviceId);
        this.runningGlobal--;
        endRunProgress(this.progressSource(), job.serviceId);
        this.pump();
        this.tick();
      });
    }
  }

  /** Pauses the service with `reason` and rejects force waiters; nothing else is recorded. */
  private refuseRun(job: Job, reason: string): void {
    let failure: Error = new Error(reason);
    try {
      this.pause(job.serviceId, reason);
    } catch (err) {
      failure = new Error(
        `${reason} (pausing failed: ${err instanceof Error ? err.message : String(err)})`,
      );
    }
    settleJob(job, failure);
  }

  private async runJob(job: Job, progress: ProgressHooks): Promise<void> {
    const ctx = resolveRunJobContext(this.sched, this.connectors, job);
    if (ctx === null) {
      return;
    }
    const { connector, row } = ctx;

    // A service that cannot run at all right now is paused BEFORE anything is recorded: no
    // configured transition, no `sync.run` egress row, no success telemetry.
    // A preflight that throws is a refusal too (fail closed): never an unhandled rejection, never
    // a force waiter left hanging.
    const refusal = preflightRefusal(connector);
    if (refusal !== null) {
      this.refuseRun(job, refusal);
      return;
    }

    const startedAt = Date.now();
    // Read once, before the run: the success path below consumes THIS floor and no later one.
    const floor = this.floors.read(job.serviceId);
    // `null`: the connector has no credential, so nothing was synced.
    let result: SyncResult | null;
    try {
      const runCtx: SyncContext = this.contextForService(job.serviceId, {
        historyFloorMs: floor?.floorMs,
        forced: job.reason === "force",
        progress,
      });
      // I29 CRITICAL 1: `platform/assemble-sync-registrations.ts` registers ~90 cloud syncables
      // with NO credential gate, and an unconfigured one's run makes no outbound call — so
      // appending unconditionally here fabricated an "authorized" `sync` egress row for every
      // registered-but-unconfigured connector's every run, on BOTH the
      // scheduled and forced paths (`forceSync` bypasses the tick-level health/enqueue gates
      // entirely, so the gate has to live here to cover it too). `isConnectorConfigured` answers
      // the same question `sync/fetch-host-boundary.ts` answers for the 5 fetch-on-miss services,
      // generalized to the full connector-secrets manifest.
      //
      // One `sync` egress row per RUN, appended before the connector makes any outbound call.
      // `per-run` is the honest granularity: a sync is a paginated run, not a call. Fail-closed —
      // a throw here aborts the run rather than syncing unrecorded (falls into the `catch` below
      // as an ordinary sync failure, since it happens before any real work started).
      const configured = await probeConnectorConfigured(this.ctx, job.serviceId);
      // The await can yield while the service is unregistered (`extension remove`): stop before
      // the egress row, the health transition (re-creates a purged row) and `sync()`.
      if (this.wasWithdrawnMidRun(job, connector)) return;
      // A sign-in may delete the old key before it writes the new one: nothing to record.
      if (!configured && job.credentialReplaced === true) {
        settleJob(job);
        return;
      }
      if (configured) {
        this.appendSyncEgress?.({
          destination: job.serviceId,
          sourceType: "sync",
          method: "sync.run",
        });
      }
      // F6/F13: the same answer, one line later, decides whether this run can honestly be
      // called a sync at all. Without it the `sync_success` below fired for the ~90 registered
      // syncables that have nothing to sync when unconfigured, so a connector nobody had set up
      // reported `healthy` with a fresh `lastSyncAt` — which is what
      // `getConnectorStatus` served to a model that has no prior to doubt it.
      transitionHealth(this.db, job.serviceId, {
        type: configured ? "configured" : "not_configured",
      });
      // And it decides whether `sync()` runs at all. An unconfigured connector's own `sync()`
      // reached a no-op, but only after starting its MCP bundle and re-reading its Vault keys
      // (~110 Vault reads, one `secret-tool` process each on Linux, ~90 connectors per wave).
      result = configured ? await connector.sync(runCtx, row.cursor) : null;
    } catch (err) {
      if (this.wasWithdrawnMidRun(job, connector)) return;
      const old = job.credentialReplaced === true;
      settleJob(job, this.records.thrown(job.serviceId, row, startedAt, err, old));
      return;
    }

    // The floor is consumed on success only; `HistoryFloors.consume` says why that is safe.
    if (this.wasWithdrawnMidRun(job, connector)) return;
    if (result === null) {
      // Not a sync: no telemetry, no success hook, the history floor left for a real run.
      this.records.skippedUnconfigured(job.serviceId, row);
      settleJob(job);
      return;
    }
    this.floors.consume(job.serviceId, floor);
    this.finishSuccessfulRun(job, row, startedAt, result);
  }

  private finishSuccessfulRun(
    job: Job,
    row: SchedulerStateRow,
    startedAt: number,
    result: SyncResult,
  ): void {
    const durationMs = this.records.success(job.serviceId, row, startedAt, result);

    // No continuation when a force job for the service is already queued: it is picked first
    // (pump takes the queue front-first and continuations are unshifted), so queueing one would
    // make the force request wait out the whole page chain. The force job resumes from the cursor
    // just persisted (or clears it on purpose for `full`), and its own run queues continuations.
    // Nor when the connector named its own next time.
    const goesOnNow = result.hasMore && result.nextSyncAt === undefined;
    if (goesOnNow && !this.queue.hasForce(job.serviceId)) {
      this.queue.unshiftContinuation(job.serviceId);
    }

    settleJob(job);
    this.onConnectorSyncSuccess?.(job.serviceId, result, durationMs);
  }

  /**
   * `true` when `connector` was unregistered (or replaced) while its `sync()` was running. Such a
   * run records NOTHING after it — no telemetry, no health transition, no notification, no success
   * hook — so a removed connector's purged health row is never re-inserted and its owner is never
   * told a connector they just removed "lost authentication". Any force waiter is settled.
   */
  private wasWithdrawnMidRun(job: Job, connector: Syncable): boolean {
    if (job.withdrawn !== true && this.connectors.get(job.serviceId) === connector) return false;
    settleJob(job, new Error("Connector removed"));
    return true;
  }
}
