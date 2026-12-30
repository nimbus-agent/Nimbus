import type { Database } from "bun:sqlite";

import type { ServiceIdentityResolver } from "../metrics/service-identity.ts";
import { codeUnitCompare } from "../util/code-unit-compare.ts";
import { parseJsonObject } from "../util/json-object.ts";
import {
  type MonitoringFacts,
  monitoringFacts,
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
  /** Null for a page. */
  readonly monitoring: MonitoringFacts | null;
};

const SOURCES = TRIGGER_SOURCES.filter((s) => s.class !== "signal");

type Source = (typeof SOURCES)[number];

export type OutageItemRow = {
  id: string;
  title: string;
  url: string | null;
  metadata: string | null;
};

/** Null where the metadata cannot be read: `json_extract` alone would fail the whole query. */
const OPENED_SQL =
  "CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.opened_at_ms') END";

/** Null for one that cannot be read or does not say when it began. */
export function outageItemOf(
  source: Source,
  row: OutageItemRow,
  resolve: ServiceIdentityResolver,
): OutageItem | null {
  const { service, type } = source;
  const meta = parseJsonObject(row.metadata);
  const facts = triggerFacts({ service, metadata: row.metadata });
  if (meta === null || facts.openedAtMs === null) return null;
  return {
    itemId: row.id,
    service,
    class: source.class,
    title: row.title,
    url: row.url,
    bound: resolve({ service, type, metadata: meta }),
    openedAtMs: facts.openedAtMs,
    facts,
    monitoring: source.class === "monitoring" ? monitoringFacts(meta) : null,
  };
}

/** The earliest first. */
export const byBeginning = (a: OutageItem, b: OutageItem): number =>
  a.openedAtMs - b.openedAtMs || codeUnitCompare(a.itemId, b.itemId);

/**
 * Those that began at or after `fromMs` and, when it is given, at or before `toMs`, the earliest first. An item
 * never changes before it begins, so its own time finds the lower end; one that ended late began earlier.
 *
 * Without `ORDER BY`: with it, SQLite reads the whole table in the order asked for once it has statistics.
 */
export function outageItemsSince(
  db: Database,
  resolve: ServiceIdentityResolver,
  fromMs: number,
  toMs?: number,
): OutageItem[] {
  const upTo = toMs === undefined ? "" : ` AND ${OPENED_SQL} <= ?`;
  // One source at a time: with all of them in one `OR` SQLite may read every item of the period instead.
  const query = db.query(
    `SELECT id, title, url, metadata FROM item
      WHERE service = ? AND type = ? AND modified_at >= ?${upTo}`,
  );
  const out: OutageItem[] = [];
  for (const source of SOURCES) {
    const { service, type } = source;
    const rows = query.all(service, type, fromMs, ...(toMs === undefined ? [] : [toMs]));
    for (const row of rows as OutageItemRow[]) {
      const item = outageItemOf(source, row, resolve);
      if (item !== null && item.openedAtMs >= fromMs) out.push(item);
    }
  }
  return out.sort(byBeginning);
}
