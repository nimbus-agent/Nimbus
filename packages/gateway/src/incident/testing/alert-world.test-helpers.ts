import type { Database } from "bun:sqlite";

import { DEFAULT_INCIDENT_CONFIG, type NimbusIncidentToml } from "../../config/incident-toml.ts";
import { createMemoryIndexDb } from "../../connectors/connector-sync-test-helpers.ts";
import { notePagesRead, type PagingService } from "../../index/paging-read-store.ts";
import type { ServiceConfig } from "../../metrics/dora-config.ts";
import {
  configMap,
  markSynced,
  resolverFor,
  serviceConfig,
  T0,
} from "../__fixtures__/index-writers.ts";
import {
  type PagerdutyFixture,
  type PrometheusFixture,
  writePagerdutyIncident,
  writePrometheusAlert,
} from "../__fixtures__/trigger-writers.ts";
import { type AlertDecision, decisionOf } from "../alert-decision-store.ts";
import { createIncidentEngine, type IncidentAssembledPayload } from "../incident-engine.ts";
import { listRecords } from "../incident-store.ts";

export const MIN = 60_000;
/** When the outage of a test begins; every time below is in minutes from here. */
export const START = T0 + 30 * 86_400_000;

/** A gateway with an index, a clock that the test moves, and the service `payment-service`. */
export function alertWorld(
  over: Partial<ServiceConfig> = {},
  others: readonly ServiceConfig[] = [],
) {
  const db: Database = createMemoryIndexDb();
  // The table is made with the real clock, which is far from the clock of a test.
  db.run("UPDATE _meta SET value = ? WHERE key = 'incident_alert_decisions_since_ms'", [
    String(START - 60 * MIN),
  ]);
  let cfg = serviceConfig(over);
  const resolver = resolverFor(cfg, ...others);
  const emitted: IncidentAssembledPayload[] = [];
  const warnings: string[] = [];
  const w = {
    db,
    emitted,
    warnings,
    now: START,
    incident: DEFAULT_INCIDENT_CONFIG as NimbusIncidentToml,
    demo: false,
    /** How many steps said that they made a record. */
    newRecordSteps: 0,
    /** `nimbus.toml` holds a service block that cannot be read. */
    broken: false,
    engine: undefined as unknown as ReturnType<typeof createIncidentEngine>,
    /** The gateway starts, or starts again: the engine forgets everything it does not store. */
    boot(): void {
      w.engine = createIncidentEngine({
        db,
        now: () => w.now,
        emit: (p) => emitted.push(p),
        onAlertRecords: () => {
          w.newRecordSteps += 1;
        },
        loadServiceConfigs: () => {
          if (w.broken) throw new Error("unreadable service block");
          return configMap(cfg, ...others);
        },
        readConfig: () => ({ incident: w.incident, pagerdutyP1Aliases: [] }),
        demo: w.demo,
        logger: { warn: (_o, msg) => warnings.push(msg) },
        yieldToEventLoop: async () => {},
      });
    },
    at(minute: number): void {
      w.now = START + minute * MIN;
    },
    /** The owner changes the settings of the service. */
    link(more: Partial<ServiceConfig>): void {
      cfg = { ...cfg, ...more };
    },
    connect(service: string): void {
      markSynced(db, service, w.now);
    },
    alert(id: string, minute: number, f: Partial<PrometheusFixture> = {}): string {
      return writePrometheusAlert(db, { id, openedAtMs: START + minute * MIN, ...f }, resolver);
    },
    page(id: string, minute: number, f: Partial<PagerdutyFixture> = {}): string {
      const openedAtMs = START + minute * MIN;
      return writePagerdutyIncident(db, { id, openedAtMs, priority: "P1", ...f }, resolver);
    },
    /** A complete sync of the monitoring tool, now. */
    async monitoringSync(
      tool: NonNullable<PrometheusFixture["tool"]> = "prometheus",
    ): Promise<void> {
      await w.engine.trigger(tool);
    },
    /** A complete sync of a paging tool, now. */
    async pagesSync(service: PagingService = "pagerduty"): Promise<void> {
      notePagesRead(db, service, w.now);
      await w.engine.trigger(service);
    },
    /** The timer ticks every 2 minutes up to `minute`. */
    async ticksUntil(minute: number): Promise<void> {
      while (w.now + 2 * MIN <= START + minute * MIN) {
        w.now += 2 * MIN;
        await w.engine.decide();
      }
    },
    decision(itemId: string): AlertDecision | null {
      return decisionOf(db, itemId);
    },
    records(): string[] {
      return listRecords(db, { limit: 1000 })
        .map((r) => r.trigger_item_id)
        .sort();
    },
  };
  w.boot();
  return w;
}

export type AlertWorld = ReturnType<typeof alertWorld>;
