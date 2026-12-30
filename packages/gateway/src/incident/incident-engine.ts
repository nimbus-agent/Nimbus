import type { Database } from "bun:sqlite";

import type { NimbusIncidentToml } from "../config/incident-toml.ts";
import type { ServiceConfig } from "../metrics/dora-config.ts";
import {
  type DecideInput,
  decideAlerts,
  hasMonitoringAlerts,
  recordItemFor,
} from "./alert-decider.ts";
import {
  decisionsWaitingFor,
  forgetRecordItem,
  noteRecordMade,
  recordsStillToMake,
} from "./alert-decision-store.ts";
import { type AssembleOutcome, assembleOne } from "./assemble.ts";
import {
  selectChangedItemIds,
  selectNewItemIds,
  selectRefreshItemIds,
  selectSameOutageItemIds,
} from "./incident-selection.ts";
import { markRecordChecked } from "./incident-store.ts";
import type { TriggerConfig } from "./trigger-facts.ts";
import { isTriggerService, type TriggerService, triggerClassOf } from "./trigger-sources.ts";

/**
 * The incident engine (Phase 10 IC3, design B). `trigger(serviceId)` runs after a sync of one of the trigger
 * services; `assembleNow(triggerItemId)` assembles one item for `incident.assemble`, `nimbus incident show` and
 * the on-call push. THE deps type is the confinement (I57 (a)): it has no connector dispatcher, no executor, no
 * egress sink, no vault and no model handle, so nothing here can reach the network or post anything. The one
 * outward signal is the injected `emit` (`incident.assembled`: a record id, a version and a status, never a title).
 *
 * An alert of a monitoring tool may be about an outage somebody was already called for, so those are decided on
 * first (`decide()`, `alert-decider.ts`): after a sync of a tool that pages or watches, and every 2 minutes.
 *
 * Single flight per service with one rerun, and single flight per trigger item: the pass and `assembleNow` go
 * through ONE function, so a call that lands while the same item is being assembled JOINS that work.
 */

export const PASS_CAP = 20;
export const FAILURE_BACKOFF_MS = 60 * 60_000;
/** A longer pause between two steps than this: the computer slept. `decide()` runs every 2 minutes. */
export const SLEEP_GAP_MS = 5 * 60_000;
const DAY_MS = 86_400_000;

export type IncidentAssembledPayload = {
  readonly recordId: string;
  readonly version: number;
  readonly status: string;
};

export type EngineConfig = {
  readonly incident: NimbusIncidentToml;
  /** `[pagerduty] severity_p1_aliases`, which widen the PagerDuty default. */
  readonly pagerdutyP1Aliases: readonly string[];
};

export type IncidentEngineDeps = {
  readonly db: Database;
  readonly now: () => number;
  readonly emit: (payload: IncidentAssembledPayload) => void;
  /** A step made a record because of an alert, maybe without a sync: the on-call push looks then. */
  readonly onAlertRecords?: () => void;
  /**
   * Throws when they cannot be read. A record is then assembled without a service and repaired later; whether
   * an alert joins, waits or opens its own is for good, so nothing is decided until they can be read again.
   */
  readonly loadServiceConfigs: () => ReadonlyMap<string, ServiceConfig>;
  readonly readConfig: () => EngineConfig;
  /** `[incident] data_schema_lookback_hours`, read per assembly; absent reads the default (24). */
  readonly readDataSchemaLookbackHours?: () => number;
  /** A demo-rooted gateway runs no sync, so `trigger` is a no-op there (I41). */
  readonly demo: boolean;
  readonly logger: {
    readonly warn: (obj: Record<string, unknown>, msg: string) => void;
    readonly info?: (obj: Record<string, unknown>, msg: string) => void;
  };
  readonly yieldToEventLoop?: () => Promise<void>;
};

export type IncidentEngine = {
  /** Never rejects. Resolves when the pass (and its rerun, if any) is done. */
  readonly trigger: (serviceId: string) => Promise<void>;
  /** Decide about the alerts of monitoring tools and make the records that follow. Never rejects. */
  readonly decide: () => Promise<void>;
  /**
   * Assemble one trigger item now; joins an assembly of the same item already in flight. For an alert that
   * joined another record that is the other record, unless `own` asks for one of its own.
   */
  readonly assembleNow: (
    triggerItemId: string,
    opts?: { readonly own?: boolean },
  ) => Promise<AssembleOutcome>;
  /** Resolves when no pass is running. For tests and orderly shutdown. */
  readonly idle: () => Promise<void>;
};

function triggerConfigOf(cfg: EngineConfig): TriggerConfig {
  return {
    severities: cfg.incident.severities,
    bigeyeSlaStatuses: cfg.incident.bigeyeSlaStatuses,
    pagerdutyP1Aliases: cfg.pagerdutyP1Aliases,
  };
}

function defaultYield(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export function createIncidentEngine(deps: IncidentEngineDeps): IncidentEngine {
  const yieldNow = deps.yieldToEventLoop ?? defaultYield;
  const inFlightItems = new Map<string, Promise<AssembleOutcome>>();
  const running = new Map<string, Promise<void>>();
  const rerun = new Set<string>();
  const failedAt = new Map<string, number>();
  let lastStepMs = deps.now();
  let awakeSinceMs = lastStepMs;

  function configsOrNone(): ReadonlyMap<string, ServiceConfig> {
    try {
      return deps.loadServiceConfigs();
    } catch (err) {
      deps.logger.warn(
        { err: String(err) },
        "incident engine: the services in nimbus.toml cannot be read; records are made without them",
      );
      return new Map();
    }
  }

  /** The one assembly path: the pass and `assembleNow` both come through here. */
  const assembleShared = (itemId: string): Promise<AssembleOutcome> => {
    const pending = inFlightItems.get(itemId);
    if (pending !== undefined) return pending;
    // Before the evidence is read: an alert that joins from now on is not in it, and the next step looks again.
    const waiting = decisionsWaitingFor(deps.db, itemId);
    const work = assembleOne(
      {
        db: deps.db,
        loadServiceConfigs: configsOrNone,
        dataSchemaLookbackHours: deps.readDataSchemaLookbackHours?.(),
        triggerConfig: () => triggerConfigOf(deps.readConfig()),
      },
      itemId,
      deps.now(),
    )
      .then((outcome) => {
        if (outcome.outcome === "created" || outcome.outcome === "updated") {
          safeEmit(outcome);
        } else if (outcome.outcome === "missing") {
          markRecordChecked(deps.db, itemId, deps.now());
        }
        settleDecisions(itemId, waiting, outcome);
        return outcome;
      })
      .finally(() => {
        inFlightItems.delete(itemId);
      });
    inFlightItems.set(itemId, work);
    return work;
  };

  /** The alerts that wait for this record learn that it exists, or that it never will. */
  function settleDecisions(itemId: string, waiting: readonly string[], o: AssembleOutcome): void {
    if (o.outcome !== "missing") {
      noteRecordMade(deps.db, itemId, waiting, deps.now());
      return;
    }
    const indexed = deps.db.query("SELECT 1 AS n FROM item WHERE id = ?").get(itemId) !== null;
    if (!indexed) forgetRecordItem(deps.db, itemId);
  }

  /** One item that somebody asked for, and when its record is new, the others about the same outage. */
  async function assembleAsked(itemId: string): Promise<AssembleOutcome> {
    const outcome = await assembleShared(itemId);
    if (outcome.outcome === "created") await sweep(neighboursOf([itemId]));
    return outcome;
  }

  /** The records about the same outage as the new ones: they name the new ones from now on. */
  function neighboursOf(created: readonly string[]): string[] {
    const nowMs = deps.now();
    const near = new Set(created.flatMap((id) => selectSameOutageItemIds(deps.db, id)));
    return [...near].filter((id) => !backsOff(id, nowMs));
  }

  function noteFailure(itemId: string, err: unknown): void {
    failedAt.set(itemId, deps.now());
    deps.logger.warn({ err: String(err), itemId }, "incident engine: assembly failed");
  }

  function safeEmit(o: Extract<AssembleOutcome, { recordId: string }>): void {
    try {
      deps.emit({ recordId: o.recordId, version: o.version, status: o.status });
    } catch (err) {
      deps.logger.warn({ err: String(err) }, "incident engine: emit failed");
    }
  }

  function backedOffCount(nowMs: number): number {
    let n = 0;
    for (const at of failedAt.values()) if (nowMs - at < FAILURE_BACKOFF_MS) n += 1;
    return n;
  }

  function backsOff(itemId: string, nowMs: number): boolean {
    const failed = failedAt.get(itemId);
    return failed !== undefined && nowMs - failed < FAILURE_BACKOFF_MS;
  }

  function candidates(service: TriggerService, cfg: EngineConfig, nowMs: number): string[] {
    const trig = triggerConfigOf(cfg);
    const ids = [
      // Whether an alert of a monitoring tool gets a record is decided, not selected.
      ...(triggerClassOf(service) === "monitoring"
        ? []
        : selectNewItemIds(deps.db, service, trig, nowMs - cfg.incident.lookbackDays * DAY_MS)),
      // Ask for enough extra rows to absorb the items in backoff, so a healthy record behind 20 failing
      // ones is still reached.
      ...selectRefreshItemIds(deps.db, service, PASS_CAP + backedOffCount(nowMs)),
      ...selectChangedItemIds(deps.db, service, nowMs),
    ];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const id of ids) {
      if (seen.has(id)) continue;
      if (backsOff(id, nowMs)) continue;
      seen.add(id);
      out.push(id);
      if (out.length === PASS_CAP) break;
    }
    return out;
  }

  /** Each once, with a pause before each, so that the gateway goes on answering. */
  async function sweep(
    ids: readonly string[],
  ): Promise<{ readonly created: string[]; readonly changed: string[] }> {
    const created: string[] = [];
    const changed: string[] = [];
    for (const id of ids) {
      await yieldNow();
      try {
        const { outcome } = await assembleShared(id);
        if (outcome === "created") created.push(id);
        if (outcome === "created" || outcome === "updated") changed.push(id);
      } catch (err) {
        noteFailure(id, err);
      }
    }
    return { created, changed };
  }

  async function onePass(service: TriggerService): Promise<void> {
    const cfg = deps.readConfig();
    if (!cfg.incident.enabled) return;
    await sweepUntilSettled(candidates(service, cfg, deps.now()));
  }

  /**
   * Concurrent records converge inside the pass: what the first sweep created or updated is looked at once more,
   * and with it, once, every record about the same outage as a new one. Answers the new ones.
   */
  async function sweepUntilSettled(ids: readonly string[]): Promise<readonly string[]> {
    const { created, changed } = await sweep(ids);
    const again = new Set([...(changed.length >= 2 ? changed : []), ...neighboursOf(created)]);
    await sweep([...again]);
    return created;
  }

  function decideInput(cfg: EngineConfig): DecideInput {
    return {
      configs: deps.loadServiceConfigs(),
      trigger: triggerConfigOf(cfg),
      lookbackDays: cfg.incident.lookbackDays,
      awakeSinceMs,
      nowMs: deps.now(),
    };
  }

  async function decideStep(): Promise<void> {
    const nowMs = deps.now();
    // A later time than now is from a clock that was ahead.
    if (nowMs - lastStepMs > SLEEP_GAP_MS || nowMs < awakeSinceMs) awakeSinceMs = nowMs;
    lastStepMs = nowMs;
    if (!hasMonitoringAlerts(deps.db)) return;
    const cfg = deps.readConfig();
    if (!cfg.incident.enabled) return;
    try {
      decideAlerts(deps.db, decideInput(cfg));
    } catch (err) {
      // What was decided before still gets its record.
      deps.logger.warn({ err: String(err) }, "incident engine: could not decide about alerts");
    }
    const due = recordsStillToMake(deps.db).filter((id) => !backsOff(id, nowMs));
    const created = await sweepUntilSettled(due.slice(0, PASS_CAP));
    if (created.length > 0) deps.onAlertRecords?.();
  }

  /** One run at a time per key; a call during a run gives one more run after it. Never rejects. */
  function single(key: string, step: () => Promise<void>): Promise<void> {
    const active = running.get(key);
    if (active !== undefined) {
      rerun.add(key);
      return active;
    }
    const p = loop(key, step);
    running.set(key, p);
    return p;
  }

  async function loop(key: string, step: () => Promise<void>): Promise<void> {
    do {
      rerun.delete(key);
      try {
        await step();
      } catch (err) {
        deps.logger.warn({ err: String(err), service: key }, "incident engine: pass failed");
      }
    } while (rerun.has(key));
    // Here and not in a `finally` of the caller: a call that comes in between would be answered by a run that ended.
    running.delete(key);
  }

  const decide = (): Promise<void> =>
    deps.demo ? Promise.resolve() : single("alert decisions", decideStep);

  return {
    trigger: (serviceId) => {
      if (deps.demo || !isTriggerService(serviceId)) return Promise.resolve();
      return single(serviceId, async () => {
        // First: a page and the alerts about the same outage then give one version, not two.
        if (triggerClassOf(serviceId) !== "signal") await decide();
        await onePass(serviceId);
      });
    },
    decide,
    assembleNow: async (triggerItemId, opts) =>
      assembleAsked(
        recordItemFor(deps.db, triggerItemId, { own: opts?.own === true, nowMs: deps.now() }, () =>
          decideInput(deps.readConfig()),
        ),
      ),
    idle: async () => {
      await Promise.all(running.values());
    },
  };
}
