import type { Database } from "bun:sqlite";

import { isConnectorConnected } from "../db/connector-connected.ts";
import { dbTransaction } from "../db/write.ts";
import { type PagingService, pagesReadMs } from "../index/paging-read-store.ts";
import type { ServiceConfig } from "../metrics/dora-config.ts";
import { buildServiceIdentityResolver } from "../metrics/service-identity.ts";
import {
  type AlertAnswer,
  decideAlert,
  type NearPage,
  OUTAGE_WINDOW_MS,
} from "./alert-decision.ts";
import {
  type AlertDecision,
  alertsWithOwnRecord,
  decisionOf,
  decisionsSinceMs,
  storeDecision,
} from "./alert-decision-store.ts";
import { OPENED_SQL, type OutageItem, outageItemsSince } from "./outage-items.ts";
import { qualifies, qualifiesSql, type TriggerConfig, triggerFacts } from "./trigger-facts.ts";
import {
  isTriggerPair,
  servicesOfClass,
  type TriggerService,
  triggerClassOf,
  triggerTypeOf,
} from "./trigger-sources.ts";

/**
 * Decides about the alerts of monitoring tools, by the rule in `alert-decision.ts`. Reads the index and writes
 * `incident_alert_decision`; it assembles nothing. Everything here is synchronous and in one transaction, so
 * two steps that come at the same moment can never decide differently about the same alert.
 *
 * An alert that does not count today (a warning, another environment, a silence) gets no decision: when a
 * setting changes or the silence ends, it is looked at again, up to `lookbackDays` after it began.
 */

export type DecideInput = {
  readonly configs: ReadonlyMap<string, ServiceConfig>;
  readonly trigger: TriggerConfig;
  readonly lookbackDays: number;
  readonly awakeSinceMs: number;
  readonly nowMs: number;
};

const DAY_MS = 86_400_000;
const MONITORING = servicesOfClass("monitoring");
/** Without a link to a service, these environments count, and an alert that names none. */
const PRODUCTION: ReadonlySet<string> = new Set(["", "prod", "production"]);

/** Whether a monitoring tool ever stored an alert here. Without one there is nothing to decide. */
export function hasMonitoringAlerts(db: Database): boolean {
  return MONITORING.some(
    (s) =>
      db
        .query("SELECT 1 AS n FROM item WHERE service = ? AND type = ? LIMIT 1")
        .get(s, triggerTypeOf(s)) !== null,
  );
}

/** Of an alert `i`: it stopped once and fired again. */
const FIRED_AGAIN =
  "CASE WHEN json_valid(i.metadata) THEN json_type(i.metadata, '$.reopened_at_ms') IS NOT NULL END";

/** The ids of alerts whose severity counts and that have no final decision, or were left out and fired again. */
function undecidedIds(db: Database, trigger: TriggerConfig, sinceMs: number): string[] {
  return MONITORING.flatMap((service) => {
    const q = qualifiesSql(service, trigger, "i");
    const rows = db
      .query(
        `SELECT i.id FROM item i LEFT JOIN incident_alert_decision d ON d.item_id = i.id
          WHERE i.service = ? AND i.type = ? AND i.modified_at >= ? AND ${q.clause}
            AND (d.state IS NULL OR d.state = 'waiting' OR (d.state = 'skipped' AND ${FIRED_AGAIN}))`,
      )
      .all(service, triggerTypeOf(service), sinceMs, ...q.params) as { id: string }[];
    return rows.map((r) => r.id);
  });
}

/** From when to when these alerts began. */
function beganBetween(db: Database, ids: readonly string[]): { from: number; to: number } | null {
  const row = db
    .query(
      `SELECT MIN(at) AS "from", MAX(at) AS "to" FROM
         (SELECT ${OPENED_SQL} AS at FROM item WHERE id IN (SELECT value FROM json_each(?)))`,
    )
    .get(JSON.stringify(ids)) as { from: unknown; to: unknown };
  return typeof row.from === "number" && typeof row.to === "number"
    ? { from: row.from, to: row.to }
    : null;
}

function countsToday(x: OutageItem): boolean {
  if (x.monitoring === null || x.monitoring.muted === "yes" || x.bound.kind === "excluded") {
    return false;
  }
  return x.bound.kind === "bound" || PRODUCTION.has(x.monitoring.environment.toLowerCase());
}

/** For each paging tool that `cfg` names and that is connected: up to when its pages are known. */
function readTimes(db: Database, cfg: ServiceConfig | undefined): (number | null)[] {
  const linked: PagingService[] = [];
  if (cfg !== undefined && cfg.pagerdutyServices.length > 0) linked.push("pagerduty");
  if (cfg !== undefined && cfg.jsmAlertTags.length > 0) linked.push("jira");
  return linked.filter((s) => isConnectorConnected(db, s)).map((s) => pagesReadMs(db, s));
}

/** The pages and alerts of one service, as the rule needs them. */
type ServiceItems = { readonly pages: NearPage[]; readonly alerts: OutageItem[] };

function byService(
  items: readonly OutageItem[],
  trigger: TriggerConfig,
): Map<string, ServiceItems> {
  const out = new Map<string, ServiceItems>();
  for (const x of items) {
    if (x.bound.kind !== "bound") continue;
    const of = out.get(x.bound.serviceId) ?? { pages: [], alerts: [] };
    out.set(x.bound.serviceId, of);
    const counts = qualifies(x.service, x.facts, trigger);
    if (x.class === "paging") of.pages.push({ ...x, qualifies: counts });
    else if (counts && x.monitoring?.muted !== "yes") of.alerts.push(x);
  }
  return out;
}

/** The wait begins at the first sight, or anew when the alert was left out until now; `storeDecision` agrees. */
function waitsAnew(before: AlertDecision | null): before is null {
  return before === null || before.state === "skipped";
}

/** Answers for one alert after the other over the same reading; an answer `own` counts for the next one. */
function asker(db: Database, input: DecideInput, items: readonly OutageItem[]) {
  const first = items[0]?.openedAtMs ?? 0;
  const last = items.at(-1)?.openedAtMs ?? 0;
  const services = byService(items, input.trigger);
  const own = alertsWithOwnRecord(db, first, last);
  const sinceMs = decisionsSinceMs(db);
  const reads = new Map<string, (number | null)[]>();
  return (x: OutageItem): AlertAnswer => {
    const serviceId = x.bound.kind === "bound" ? x.bound.serviceId : null;
    const of = serviceId === null ? undefined : services.get(serviceId);
    if (serviceId !== null && !reads.has(serviceId)) {
      reads.set(serviceId, readTimes(db, input.configs.get(serviceId)));
    }
    const before = decisionOf(db, x.itemId);
    const answer = decideAlert({
      openedAtMs: x.openedAtMs,
      closedAtMs: x.facts.closedAtMs,
      baseline: x.monitoring?.baseline === true,
      reopenedAtMs: x.monitoring?.reopenedAtMs ?? null,
      firstSeenMs: waitsAnew(before) ? input.nowMs : before.createdAtMs,
      awakeSinceMs: input.awakeSinceMs,
      nowMs: input.nowMs,
      sinceMs,
      pages: of?.pages ?? [],
      ownAlerts: of?.alerts.filter((a) => own.has(a.itemId) && a.itemId !== x.itemId) ?? [],
      pagesReadMs: serviceId === null ? [] : (reads.get(serviceId) ?? []),
    });
    if (answer.state === "own") own.add(x.itemId);
    return answer;
  };
}

function storeAnswer(db: Database, x: OutageItem, answer: AlertAnswer, nowMs: number): void {
  let recordItemId: string | null = null;
  if (answer.state === "joined") recordItemId = answer.recordItemId;
  if (answer.state === "own") recordItemId = x.itemId;
  const { itemId, openedAtMs } = x;
  storeDecision(db, { itemId, state: answer.state, openedAtMs, recordItemId }, nowMs);
}

/** Every alert that is not decided yet, the earliest first. */
export function decideAlerts(db: Database, input: DecideInput): void {
  dbTransaction(db, () => {
    const sinceMs = input.nowMs - input.lookbackDays * DAY_MS;
    const undecided = new Set(undecidedIds(db, input.trigger, sinceMs));
    const began = beganBetween(db, [...undecided]);
    if (began === null) return;
    const resolve = buildServiceIdentityResolver(input.configs);
    const from = Math.max(began.from, sinceMs) - OUTAGE_WINDOW_MS;
    const items = outageItemsSince(db, resolve, from, began.to + OUTAGE_WINDOW_MS);
    const ask = asker(db, input, items);
    for (const x of items) {
      if (!undecided.has(x.itemId) || x.openedAtMs < sinceMs || !countsToday(x)) continue;
      const before = decisionOf(db, x.itemId);
      const answer = ask(x);
      // Still waiting, or still left out: the row says so already.
      if (before?.state === answer.state && before.createdAtMs <= input.nowMs) continue;
      storeAnswer(db, x, answer, input.nowMs);
    }
  });
}

function giveOwnRecord(db: Database, itemId: string, openedAtMs: number, nowMs: number): void {
  if (decisionOf(db, itemId)?.state === "own") return;
  storeDecision(db, { itemId, state: "own", openedAtMs, recordItemId: itemId }, nowMs);
}

const isIndexed = (db: Database, itemId: string): boolean =>
  db.query("SELECT 1 AS n FROM item WHERE id = ?").get(itemId) !== null;

/** What a person who asks for the record of an undecided alert gets: the rule's answer, but never a wait. */
function askFor(db: Database, itemId: string, input: DecideInput, openedAtMs: number): string {
  const resolve = buildServiceIdentityResolver(input.configs);
  const from = openedAtMs - OUTAGE_WINDOW_MS;
  const items = outageItemsSince(db, resolve, from, openedAtMs + OUTAGE_WINDOW_MS);
  const x = items.find((i) => i.itemId === itemId);
  const answer = x === undefined ? undefined : asker(db, input, items)(x);
  if (x !== undefined && answer?.state === "joined") {
    storeAnswer(db, x, answer, input.nowMs);
    return answer.recordItemId;
  }
  giveOwnRecord(db, itemId, openedAtMs, input.nowMs);
  return itemId;
}

function joinedRecordItem(db: Database, d: AlertDecision | null): string | null {
  if (d?.state !== "joined" || d.recordItemId === null) return null;
  return isIndexed(db, d.recordItemId) ? d.recordItemId : null;
}

/**
 * The item whose record answers for `itemId`: the item itself, or what it joined. An alert that has no record
 * yet gets its own, because somebody asked; `ask.own` gives it one although it joined another.
 */
export function recordItemFor(
  db: Database,
  itemId: string,
  ask: { readonly own: boolean; readonly nowMs: number },
  /** Only read for an alert that nobody decided on: it fails when the settings cannot be read. */
  input: () => DecideInput,
): string {
  const row = db
    .query("SELECT service, type, modified_at, metadata FROM item WHERE id = ?")
    .get(itemId) as {
    service: string;
    type: string;
    modified_at: number;
    metadata: string | null;
  } | null;
  if (row === null || !isTriggerPair(row.service, row.type)) return itemId;
  const service: TriggerService = row.service;
  if (triggerClassOf(service) !== "monitoring") return itemId;
  const openedAtMs =
    triggerFacts({ service, metadata: row.metadata }).openedAtMs ?? row.modified_at;
  return dbTransaction(db, (): string => {
    const decision = decisionOf(db, itemId);
    if (!ask.own && decision === null) return askFor(db, itemId, input(), openedAtMs);
    const joined = ask.own ? null : joinedRecordItem(db, decision);
    if (joined !== null) return joined;
    giveOwnRecord(db, itemId, openedAtMs, ask.nowMs);
    return itemId;
  });
}
