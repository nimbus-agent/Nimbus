import type { Database } from "bun:sqlite";

import type { ServiceIdentityResolver } from "../../metrics/service-identity.ts";
import { decisionOf } from "../alert-decision-store.ts";
import type { AlsoReportedLane, AlsoReportedView, GapNote } from "../incident-record-types.ts";
import { getByTriggerItem } from "../incident-store.ts";
import { type OutageItem, outageItemsSince } from "../outage-items.ts";
import { monitoringFacts, qualifies, type TriggerConfig } from "../trigger-facts.ts";
import { type TriggerService, triggerClassOf } from "../trigger-sources.ts";
import { CONCURRENT_WINDOW_MS, codeUnitCompare, gap, oneLine } from "./caps.ts";

/**
 * What other tools reported about the same outage: the pages and monitoring alerts of the same service that
 * began within 30 minutes of this one, of any severity. The section says how near they are in time, nothing
 * about a cause. Null when there is none, so a record without neighbours stays as it was.
 */

export const ALSO_REPORTED_CAP = 10;

export type AlsoReportedInput = {
  readonly triggerItemId: string;
  readonly triggerService: TriggerService;
  readonly boundService: string;
  readonly openedAtMs: number;
  readonly resolve: ServiceIdentityResolver;
  /** Which severities come first. Read only when there is something to put in order. */
  readonly triggerConfig: () => TriggerConfig;
};

function recordOf(db: Database, itemId: string, triggerItemId: string): AlsoReportedView["record"] {
  const own = getByTriggerItem(db, itemId);
  if (own !== null) return own.id;
  const decision = decisionOf(db, itemId);
  return decision?.state === "joined" && decision.recordItemId === triggerItemId ? "joined" : null;
}

export function alsoReportedLane(db: Database, q: AlsoReportedInput): AlsoReportedLane | null {
  if (triggerClassOf(q.triggerService) === "signal") return null;
  const distance = (x: OutageItem): number => Math.abs(x.openedAtMs - q.openedAtMs);
  const from = q.openedAtMs - CONCURRENT_WINDOW_MS;
  const near = outageItemsSince(db, q.resolve, from, q.openedAtMs + CONCURRENT_WINDOW_MS).filter(
    (x) =>
      x.itemId !== q.triggerItemId &&
      x.bound.kind === "bound" &&
      x.bound.serviceId === q.boundService &&
      x.monitoring?.muted !== "yes",
  );
  if (near.length === 0) return null;
  const config = q.triggerConfig();
  const rank = new Map(near.map((x) => [x.itemId, qualifies(x.service, x.facts, config) ? 0 : 1]));
  near.sort(
    (a, b) =>
      (rank.get(a.itemId) ?? 1) - (rank.get(b.itemId) ?? 1) ||
      distance(a) - distance(b) ||
      codeUnitCompare(a.itemId, b.itemId),
  );
  return {
    total: near.length,
    items: near.slice(0, ALSO_REPORTED_CAP).map((x) => ({
      id: x.itemId,
      service: x.service,
      title: oneLine(x.title),
      url: x.url,
      severity: x.facts.severity === null ? null : oneLine(x.facts.severity, 60),
      openedAtMs: x.openedAtMs,
      record: recordOf(db, x.itemId, q.triggerItemId),
      rule: "same_service_30m",
    })),
  };
}

/** What the monitoring tool could not say about the alert this record is about. */
export function monitoringGaps(
  service: TriggerService,
  meta: Record<string, unknown> | null,
): GapNote[] {
  if (triggerClassOf(service) !== "monitoring" || meta === null) return [];
  const facts = monitoringFacts(meta);
  const out: GapNote[] = [];
  if (facts.muted === "unknown") {
    out.push(gap("missing_entity_type", "Whether this alert was silenced is unknown."));
  }
  if (!facts.openedExact) {
    out.push(
      gap(
        "missing_entity_type",
        "This alert was already firing when Nimbus first looked, so it may have begun earlier.",
      ),
    );
  }
  return out;
}
