import type { Database } from "bun:sqlite";

import type { NimbusIncidentToml } from "../config/incident-toml.ts";
import type { ServiceConfig } from "../metrics/dora-config.ts";
import type { AssembleOutcome } from "./assemble.ts";
import { assembleThreat } from "./threat-record.ts";
import { selectChangedThreats, selectNewThreats } from "./threat-selection.ts";

/**
 * Keeps the records of security threats (Phase 12, I75): one per threat the settings ask for, closed when the threat is.
 * It runs after each sync of GuardDuty and every 2 minutes. Like the incident engine it holds nothing that could reach
 * the network, and unlike it no event tells other programs of a record: the one signal is a notice on this computer,
 * with a number and a severity and nothing about the threat.
 */

const CHANGED_AT_ONCE = 50;
const NEW_AT_ONCE = 20;
const FAILURE_BACKOFF_MS = 60 * 60_000;
/** While more threats wait for a record than one step makes, a notice comes this often at most. */
const NOTICE_EVERY_MS = 60 * 60_000;
const WORST_FIRST = ["critical", "high", "medium", "low"];

export type ThreatEngineDeps = {
  readonly db: Database;
  readonly now: () => number;
  readonly readConfig: () => NimbusIncidentToml;
  readonly loadServiceConfigs: () => ReadonlyMap<string, ServiceConfig>;
  /** Whether a sync of GuardDuty is running. */
  readonly isSyncing: () => boolean;
  readonly notify: (title: string, body: string) => void;
  /** A demo-rooted gateway runs no sync (I41). */
  readonly demo: boolean;
  readonly logger: { readonly warn: (obj: Record<string, unknown>, msg: string) => void };
};

export type ThreatEngine = {
  /** Never rejects. */
  readonly step: (cause: "sync" | "timer") => Promise<void>;
  /** The record of a threat somebody asked for, whatever its severity, age or state. */
  readonly assembleNow: (itemId: string) => AssembleOutcome;
  /** Resolves when no step is running. */
  readonly idle: () => Promise<void>;
};

const COMMAND = 'Run "nimbus incident list --source guardduty" to see';

function noticeOf(made: number, worst: string): string {
  return made === 1
    ? `1 new security threat, severity ${worst}. ${COMMAND} it.`
    : `${String(made)} new security threats, the most severe ${worst}. ${COMMAND} them.`;
}

export function createThreatEngine(deps: ThreatEngineDeps): ThreatEngine {
  const { db, now, logger } = deps;
  const failedAt = new Map<string, number>();
  let running: Promise<void> | null = null;
  let again = false;
  /** The severities of the new records no notice has told of yet. */
  let untold: string[] = [];
  let toldAt = Number.NEGATIVE_INFINITY;

  function tell(severities: readonly string[], moreWait: boolean): void {
    untold.push(...severities);
    const worst = WORST_FIRST.find((s) => untold.includes(s));
    if (worst === undefined || (moreWait && now() - toldAt < NOTICE_EVERY_MS)) return;
    deps.notify("Nimbus", noticeOf(untold.length, worst));
    untold = [];
    toldAt = now();
  }

  function configsOrNone(): ReadonlyMap<string, ServiceConfig> {
    try {
      return deps.loadServiceConfigs();
    } catch (err) {
      const said = "threat records: the services in nimbus.toml cannot be read; made without them";
      logger.warn({ err: String(err) }, said);
      return new Map();
    }
  }

  function forgetOldFailures(): void {
    const nowMs = now();
    for (const [id, at] of failedAt) if (nowMs - at >= FAILURE_BACKOFF_MS) failedAt.delete(id);
  }

  /** Each in turn, with a pause before each, so that the gateway goes on answering. Answers the new open ones. */
  async function makeAll(ids: readonly string[]): Promise<ReadonlySet<string>> {
    const made = new Set<string>();
    if (ids.length === 0) return made;
    const configs = configsOrNone();
    for (const id of ids) {
      await new Promise((resolve) => setImmediate(resolve));
      try {
        const o = assembleThreat({ db, configs }, id, now());
        if (o.outcome === "created" && o.status === "open") made.add(id);
      } catch (err) {
        failedAt.set(id, now());
        logger.warn({ err: String(err), itemId: id }, "threat records: one could not be made");
      }
    }
    return made;
  }

  /** The first `max` that did not fail within the hour. `select` is asked for as many more as failed. */
  function dueOf<T extends { readonly id: string }>(
    max: number,
    select: (limit: number) => readonly T[],
  ): readonly T[] {
    return select(max + failedAt.size)
      .filter(({ id }) => !failedAt.has(id))
      .slice(0, max);
  }

  async function oneStep(): Promise<void> {
    const { enabled, guarddutySeverities: severities, ...days } = deps.readConfig();
    forgetOldFailures();
    const changed = dueOf(CHANGED_AT_ONCE, (n) =>
      selectChangedThreats(db, n).map((id) => ({ id })),
    );
    await makeAll(changed.map(({ id }) => id));
    // Switched off, no record is opened. One that is there still says whether its threat is open.
    if (!enabled || severities.length === 0) return;
    const fresh = dueOf(NEW_AT_ONCE, (limit) =>
      selectNewThreats(db, { ...days, severities, limit, nowMs: now() }),
    );
    const made = await makeAll(fresh.map(({ id }) => id));
    const told = fresh.filter(({ id }) => made.has(id)).map((t) => t.severity);
    tell(told, fresh.length === NEW_AT_ONCE);
  }

  async function untilSettled(): Promise<void> {
    do {
      again = false;
      try {
        await oneStep();
      } catch (err) {
        logger.warn({ err: String(err) }, "threat records: a step failed");
      }
    } while (again);
    running = null;
  }

  return {
    step: (cause) => {
      if (deps.demo) return Promise.resolve();
      if (running !== null) {
        again ||= cause === "sync";
        return running;
      }
      // A sync stores what it finds in parts: a finding must not get a record because its attack sequence comes in the
      // next part. The scheduler still counts the run that has just ended, so the step after a sync does not ask.
      if (cause === "timer" && deps.isSyncing()) return Promise.resolve();
      running = untilSettled();
      return running;
    },
    assembleNow: (itemId) => assembleThreat({ db, configs: configsOrNone() }, itemId, now()),
    idle: () => running ?? Promise.resolve(),
  };
}
