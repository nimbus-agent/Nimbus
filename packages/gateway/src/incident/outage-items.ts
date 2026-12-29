import type { Database } from "bun:sqlite";

import type { ServiceIdentityResolver } from "../metrics/service-identity.ts";
import { parseJsonObject } from "../util/json-object.ts";
import {
  type MonitoringFacts,
  monitoringFacts,
  qualifies,
  type TriggerConfig,
  type TriggerFacts,
  triggerFacts,
} from "./trigger-facts.ts";
import { TRIGGER_SOURCES, type TriggerClass, type TriggerService } from "./trigger-sources.ts";

/**
 * What pages and monitoring alerts the index holds since a moment, each linked to a service with the settings
 * as they are now. Read-only. Two of the same service that began close to each other are about the same outage.
 */

export type OutageItem = {
  readonly itemId: string;
  readonly service: TriggerService;
  readonly class: TriggerClass;
  readonly title: string;
  readonly url: string | null;
  /** The configured service it belongs to; `excluded`: it is about something that service left out. */
  readonly bound:
    | { readonly kind: "bound"; readonly serviceId: string }
    | { readonly kind: "excluded" | "unknown" };
  readonly openedAtMs: number;
  readonly facts: TriggerFacts;
  /** It gets a record by its severity. */
  readonly qualifies: boolean;
  /** Null for a page. */
  readonly monitoring: MonitoringFacts | null;
};

const SOURCES = TRIGGER_SOURCES.filter((s) => s.class !== "signal");
const PAIRS = SOURCES.map(() => "(service = ? AND type = ?)").join(" OR ");

type Row = {
  id: string;
  service: TriggerService;
  type: string;
  title: string;
  url: string | null;
  metadata: string | null;
};

/** Those that began at or after `fromMs`, the earliest first. An item never changes before it begins. */
export function outageItemsSince(
  db: Database,
  resolve: ServiceIdentityResolver,
  config: TriggerConfig,
  fromMs: number,
): OutageItem[] {
  const rows = db
    .query(
      `SELECT id, service, type, title, url, metadata FROM item
        WHERE (${PAIRS}) AND modified_at >= ? ORDER BY id`,
    )
    .all(...SOURCES.flatMap((s) => [s.service, s.type]), fromMs) as Row[];
  const out: OutageItem[] = [];
  for (const r of rows) {
    const meta = parseJsonObject(r.metadata);
    const facts = triggerFacts({ service: r.service, metadata: r.metadata });
    if (meta === null || facts.openedAtMs === null || facts.openedAtMs < fromMs) continue;
    const source = SOURCES.find((s) => s.service === r.service) as (typeof SOURCES)[number];
    out.push({
      itemId: r.id,
      service: r.service,
      class: source.class,
      title: r.title,
      url: r.url,
      bound: resolve({ service: r.service, type: r.type, metadata: meta }),
      openedAtMs: facts.openedAtMs,
      facts,
      qualifies: qualifies(r.service, facts, config),
      monitoring: source.class === "monitoring" ? monitoringFacts(meta) : null,
    });
  }
  return out.sort((a, b) => a.openedAtMs - b.openedAtMs);
}
